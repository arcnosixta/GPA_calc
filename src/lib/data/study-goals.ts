import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/lib/database.types";
import type { StudyGoalDraft, StudyGoalRecord, StudyGoalRepository, StudyGoalScope } from "./study-goal-contract";
import { requireUser } from "./profile";
import { SessionExpiredError } from "./errors";

type GoalRow = { id: string; student_id: string; target_gpa: number; created_at: string; updated_at: string };
type SubjectRow = GoalRow & { student_subject_id: string };
type SemesterRow = GoalRow & { academic_year: string; semester: number };
// Kural regenerates the shared Database type after applying the migration.
type GoalDatabase = Database & { public: Database["public"] & {
  Tables: Database["public"]["Tables"] & {
    subject_goals: { Row: SubjectRow; Insert: never; Update: never; Relationships: [] };
    semester_goals: { Row: SemesterRow; Insert: never; Update: never; Relationships: [] };
  };
  Functions: Database["public"]["Functions"] & {
    save_study_goal: { Args: {
      p_kind: string; p_student_subject_id: string | null; p_academic_year: string | null;
      p_semester: number | null; p_target_gpa: number; p_expected_id: string | null; p_expected_updated_at: string | null;
    }; Returns: Json };
    delete_study_goal: { Args: { p_goal_id: string; p_expected_updated_at: string }; Returns: string };
  };
} };
type Client = SupabaseClient<GoalDatabase>;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const conflictText = "Цель изменена в другом окне. Перечитайте данные и повторите изменение.";
function fail(message: string): never { throw new Error(message); }
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value); }
function validGpa(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 4 && Number(value.toFixed(2)) === value;
}
function validScope(value: unknown): value is StudyGoalScope {
  if (!record(value)) return false;
  if (value.kind === "subject") return typeof value.studentSubjectId === "string" && uuid.test(value.studentSubjectId);
  return value.kind === "semester" && typeof value.academicYearId === "string" && /^\d{4}-\d{4}$/.test(value.academicYearId) &&
    Number(value.academicYearId.slice(5)) === Number(value.academicYearId.slice(0, 4)) + 1 &&
    typeof value.semester === "number" && Number.isInteger(value.semester) && value.semester >= 1 && value.semester <= 8;
}
function key(scope: StudyGoalScope) {
  return scope.kind === "subject" ? `subject:${scope.studentSubjectId}` : `semester:${scope.academicYearId}:${scope.semester}`;
}
function goal(value: unknown, userId: string): StudyGoalRecord {
  if (!record(value) || typeof value.id !== "string" || !uuid.test(value.id) || value.userId !== userId ||
    !validScope(value.scope) || !validGpa(value.targetGpa) ||
    typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) ||
    typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))) {
    return fail("Не удалось проверить данные цели. Перечитайте данные.");
  }
  return value as StudyGoalRecord;
}
function fromRow(row: SubjectRow | SemesterRow, userId: string) {
  return goal({ id: row.id, userId: row.student_id, targetGpa: row.target_gpa,
    createdAt: row.created_at, updatedAt: row.updated_at,
    scope: "student_subject_id" in row ? { kind: "subject", studentSubjectId: row.student_subject_id } :
      { kind: "semester", academicYearId: row.academic_year, semester: row.semester },
  }, userId);
}
function explain(error: unknown): Error {
  if (error instanceof Error) return error;
  const value = record(error) ? error : {};
  const messages: Record<string, string> = {
    STUDY_GOAL_CONFLICT: conflictText,
    STUDY_GOAL_NOT_FOUND: "Цель уже удалена или недоступна. Перечитайте данные.",
    STUDY_GOAL_FORBIDDEN: "Нет доступа к этой личной цели. Перечитайте данные своего аккаунта.",
    STUDY_GOAL_INVALID: "Укажите GPA от 0 до 4 с точностью до двух знаков и существующий учебный период.",
  };
  if (typeof value.message === "string" && messages[value.message]) return new Error(messages[value.message]);
  if (["42P01", "42883", "PGRST202", "PGRST205"].includes(String(value.code))) return new Error("Хранение целей ещё не подключено к этой базе данных.");
  if (["23503", "23514", "22023", "22P02"].includes(String(value.code))) return new Error("Проверьте GPA, личный предмет и учебный период. Затем перечитайте данные.");
  if (value.code === "42501" || value.status === 401) return new SessionExpiredError();
  return new Error("Не удалось подтвердить изменение или загрузить цели. Проверьте сеть и перечитайте данные.");
}

async function session(userId: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!uuid.test(userId)) throw new SessionExpiredError();
  const { client: shared, user } = await requireUser();
  if (user.id !== userId) throw new SessionExpiredError();
  const client = shared as Client;
  let changed = false;
  const subscription = client.auth.onAuthStateChange((event, current) => {
    if (event === "SIGNED_OUT" || (current && current.user.id !== userId)) changed = true;
  }).data.subscription;
  try {
    const result = await client.auth.getSession();
    if (result.error) throw result.error;
    const token = result.data.session?.access_token;
    if (!token) throw new SessionExpiredError();
    const verified = await client.auth.getUser(token);
    if (verified.error) throw verified.error;
    if (verified.data.user?.id !== userId || changed) throw new SessionExpiredError();
    signal?.throwIfAborted();
    return { client, token, close: () => subscription.unsubscribe(), async check() {
      signal?.throwIfAborted();
      if (changed || (await requireUser()).user.id !== userId) throw new SessionExpiredError();
      signal?.throwIfAborted();
      if (changed) throw new SessionExpiredError();
    } };
  } catch (error) { subscription.unsubscribe(); throw error; }
}
type Session = Awaited<ReturnType<typeof session>>;

async function readRows(context: Session, userId: string, signal?: AbortSignal): Promise<StudyGoalRecord[]> {
  async function table(name: "subject_goals" | "semester_goals") {
    const records: StudyGoalRecord[] = [];
    for (let offset = 0; ; offset += 200) {
      let query = context.client.from(name).select("*").eq("student_id", userId).order("id").range(offset, offset + 199)
        .setHeader("Authorization", `Bearer ${context.token}`);
      if (signal) query = query.abortSignal(signal);
      const result = await query;
      if (result.error) throw result.error;
      if (!Array.isArray(result.data)) fail("Не удалось проверить список целей.");
      records.push(...result.data.map((row) => fromRow(row, userId)));
      if (result.data.length < 200) return records;
    }
  }
  const result = (await Promise.all([table("subject_goals"), table("semester_goals")])).flat();
  if (new Set(result.map((item) => item.id)).size !== result.length || new Set(result.map((item) => key(item.scope))).size !== result.length) {
    fail("Найдены противоречивые цели. Перечитайте данные.");
  }
  await context.check();
  return result;
}

export function createStudyGoalRepository(): StudyGoalRepository {
  // Only server-confirmed revisions are cached in memory, never localStorage.
  const snapshots = new Map<string, Map<string, StudyGoalRecord>>();
  const versions = new Map<string, number>();
  type Load = { controller: AbortController; promise: Promise<StudyGoalRecord[]>; readers: number };
  const loads = new Map<string, Load>();

  async function load(userId: string, signal: AbortSignal) {
    const version = versions.get(userId) ?? 0;
    const context = await session(userId, signal);
    try {
      const result = await readRows(context, userId, signal);
      if (version !== (versions.get(userId) ?? 0)) fail("Цели обновились во время загрузки. Перечитайте данные.");
      snapshots.set(userId, new Map(result.map((item) => [key(item.scope), item])));
      return result;
    } finally { context.close(); }
  }

  function list(userId: string, signal?: AbortSignal): Promise<StudyGoalRecord[]> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let running = loads.get(userId);
    if (!running) {
      const controller = new AbortController();
      const promise = load(userId, controller.signal).catch((error) => { throw explain(error); });
      running = { controller, promise, readers: 0 };
      loads.set(userId, running);
      const clear = () => { if (loads.get(userId) === running) loads.delete(userId); };
      void promise.then(clear, clear);
    }
    const shared = running;
    shared.readers++;
    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = () => {
        if (finished) return false;
        finished = true; signal?.removeEventListener("abort", abort); shared.readers--;
        if (shared.readers === 0) {
          if (loads.get(userId) === shared) loads.delete(userId);
          shared.controller.abort();
        }
        return true;
      };
      const abort = () => { if (finish()) reject(signal?.reason); };
      signal?.addEventListener("abort", abort, { once: true });
      shared.promise.then((records) => { if (finish()) resolve(structuredClone(records)); }, (error) => { if (finish()) reject(error); });
    });
  }

  async function save(userId: string, draft: StudyGoalDraft, signal?: AbortSignal) {
    if (!draft || !validScope(draft.scope) || !validGpa(draft.targetGpa)) fail("Укажите GPA от 0 до 4 с точностью до двух знаков и правильную область цели.");
    const input = structuredClone(draft);
    const scopeKey = key(input.scope);
    const snapshot = snapshots.get(userId);
    let previous = snapshot?.get(scopeKey);
    const context = await session(userId, signal);
    try {
      if (!snapshot) previous = (await list(userId, signal)).find((item) => key(item.scope) === scopeKey);
      await context.check();
      versions.set(userId, (versions.get(userId) ?? 0) + 1);
      let query = context.client.rpc("save_study_goal", {
        p_kind: input.scope.kind,
        p_student_subject_id: input.scope.kind === "subject" ? input.scope.studentSubjectId : null,
        p_academic_year: input.scope.kind === "semester" ? input.scope.academicYearId : null,
        p_semester: input.scope.kind === "semester" ? input.scope.semester : null,
        p_target_gpa: input.targetGpa, p_expected_id: previous?.id ?? null, p_expected_updated_at: previous?.updatedAt ?? null,
      }).setHeader("Authorization", `Bearer ${context.token}`);
      if (signal) query = query.abortSignal(signal);
      const response = await query;
      if (response.error) throw response.error;
      const saved = goal(response.data, userId);
      if (key(saved.scope) !== scopeKey || saved.targetGpa !== input.targetGpa) fail("Сохранение цели не подтверждено. Перечитайте данные.");
      const confirmed = (await readRows(context, userId, signal)).find((item) => item.id === saved.id);
      if (!confirmed || key(confirmed.scope) !== scopeKey || confirmed.targetGpa !== saved.targetGpa || confirmed.updatedAt !== saved.updatedAt) fail(conflictText);
      snapshots.get(userId)!.set(scopeKey, confirmed);
      return structuredClone(confirmed);
    } catch (error) { throw explain(error); } finally { context.close(); }
  }

  async function remove(userId: string, goalId: string, signal?: AbortSignal) {
    if (!uuid.test(goalId)) fail("Неверный идентификатор цели.");
    const snapshot = snapshots.get(userId);
    let previous = snapshot && [...snapshot.values()].find((item) => item.id === goalId);
    const context = await session(userId, signal);
    try {
      if (!snapshot) previous = (await list(userId, signal)).find((item) => item.id === goalId);
      if (!previous) fail("Цель уже удалена или недоступна. Перечитайте данные.");
      await context.check();
      versions.set(userId, (versions.get(userId) ?? 0) + 1);
      let query = context.client.rpc("delete_study_goal", { p_goal_id: goalId, p_expected_updated_at: previous.updatedAt })
        .setHeader("Authorization", `Bearer ${context.token}`);
      if (signal) query = query.abortSignal(signal);
      const response = await query;
      if (response.error) throw response.error;
      if (response.data !== goalId) fail("Удаление цели не подтверждено. Перечитайте данные.");
      const confirmed = await readRows(context, userId, signal);
      if (confirmed.some((item) => item.id === goalId)) fail("Удаление цели не подтверждено. Перечитайте данные.");
      snapshots.get(userId)!.delete(key(previous.scope));
    } catch (error) { throw explain(error); } finally { context.close(); }
  }

  return { list, save, remove };
}

export const studyGoalRepository: StudyGoalRepository = createStudyGoalRepository();

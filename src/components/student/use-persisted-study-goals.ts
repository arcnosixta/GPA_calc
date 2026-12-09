"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { StudyGoalRecord, StudyGoalRepository, StudyGoalScope } from "@/lib/data/study-goal-contract";

type Outcome = { ok: true; record: StudyGoalRecord | null } | { ok: false };
type State = { context: string; record: StudyGoalRecord | null; busy: boolean; loaded: boolean; error: string };
type Change = { scope: StudyGoalScope; record: StudyGoalRecord | null; ready: boolean; targetGpa?: number };
const conflictMessage = "Цель изменена в другом окне. Перечитайте данные перед новым сохранением.";

function scopeKey(scope: StudyGoalScope) {
  return scope.kind === "subject" ? `subject:${scope.studentSubjectId}` : `semester:${scope.academicYearId}:${scope.semester}`;
}

export function usePersistedStudyGoals(userId: string, scope: StudyGoalScope, repository?: StudyGoalRepository) {
  const key = scopeKey(scope);
  const context = JSON.stringify([userId, key]);
  const [state, setState] = useState<State>({ context, record: null, busy: Boolean(repository), loaded: !repository, error: "" });
  const operation = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const generation = useRef(0);
  const visible = state.context === context ? state : { context, record: null, busy: Boolean(repository), loaded: !repository, error: "" };

  useEffect(() => {
    const lifecycle = generation;
    mounted.current = true;
    lifecycle.current++;
    return () => {
      mounted.current = false;
      lifecycle.current++;
      operation.current?.abort();
      operation.current = null;
    };
  }, [context, repository]);

  const run = useCallback(async (action: "load" | "save" | "remove", change?: Change): Promise<Outcome> => {
    if (!mounted.current || operation.current) return { ok: false };
    if (!repository) return { ok: true, record: null };
    if (action !== "load" && !change?.ready) return { ok: false };
    const abort = new AbortController();
    operation.current = abort;
    const version = ++generation.current;
    const current = () => mounted.current && !abort.signal.aborted && generation.current === version;
    const timeout = setTimeout(() => {
      if (!current()) return;
      abort.abort();
      generation.current++;
      operation.current = null;
      setState((previous) => ({ ...previous, context, busy: false, loaded: false,
        error: "Ответ не получен. Перечитайте цель: сохранение пока не подтверждено." }));
    }, 25000);
    setState((previous) => ({ context, record: previous.context === context ? previous.record : null, busy: true, loaded: false, error: "" }));

    function ownRecord(records: StudyGoalRecord[]) {
      if (records.some((item) => item.userId !== userId)) throw new Error("Владелец целей изменился. Повторите загрузку.");
      const matching = records.filter((item) => scopeKey(item.scope) === key);
      if (matching.length > 1) throw new Error("Получены две записи одной цели. Повторите загрузку.");
      return matching[0] ?? null;
    }

    try {
      const before = ownRecord(await repository.list(userId, abort.signal));
      if (!current()) return { ok: false };
      if (action !== "load") {
        // Keep the editor's original version: another panel's refresh must not
        // silently allow overwriting a goal changed in a different window.
        if (before?.id !== change!.record?.id || before?.updatedAt !== change!.record?.updatedAt) throw new Error(conflictMessage);
        if (action === "remove") {
          if (!before) throw new Error("Сохранённая цель уже отсутствует. Перечитайте данные.");
          await repository.remove(userId, before.id, abort.signal);
        } else {
          const saved = await repository.save(userId, { scope: change!.scope, targetGpa: change!.targetGpa! }, abort.signal);
          if (saved.userId !== userId || scopeKey(saved.scope) !== key || saved.targetGpa !== change!.targetGpa) {
            throw new Error("Ответ относится к другой цели. Повторите загрузку.");
          }
        }
        if (!current()) return { ok: false };
      }
      const record = action === "load" ? before : ownRecord(await repository.list(userId, abort.signal));
      if (!current()) return { ok: false };
      if (action === "remove" ? record !== null : action === "save" && record?.targetGpa !== change!.targetGpa) {
        throw new Error("Не удалось подтвердить изменение цели. Перечитайте данные.");
      }
      setState({ context, record, busy: false, loaded: true, error: "" });
      return { ok: true, record };
    } catch (cause) {
      if (current()) setState((previous) => ({ ...previous, context, busy: false, loaded: false,
        error: cause instanceof Error ? cause.message : "Не удалось получить или изменить цель. Повторите запрос." }));
      return { ok: false };
    } finally {
      clearTimeout(timeout);
      if (operation.current === abort) operation.current = null;
    }
  }, [context, key, repository, userId]);

  const load = useCallback(() => run("load"), [run]);
  const change = { scope, record: visible.record, ready: visible.loaded && !visible.busy };
  return { ...visible, load, save: (targetGpa: number) => run("save", { ...change, targetGpa }), remove: () => run("remove", change) };
}

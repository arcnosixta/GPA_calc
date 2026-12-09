"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Button, Card, Field, Input } from "@/components/ui";
import type { StudyGoalRecord, StudyGoalRepository, StudyGoalScope } from "@/lib/data/study-goal-contract";
import { calculateSemesterGoal, calculateSubjectGoal, minimumScoreForGoal, type GoalOutcome, type GoalPlan, type SemesterGoalSubject, type SubjectGoalResult } from "@/lib/study-goals";
import { goalScopeKey, goalStatusText, parseGoalInput, parseWeeklyScenario } from "./study-goal-ui";

export type StudyGoalPanelProps = {
  userId: string;
  scope: StudyGoalScope;
  subjects: readonly SemesterGoalSubject[];
  subjectNames?: Readonly<Record<string, string>>;
  title: string;
  contextLabel: string;
  repository?: StudyGoalRepository;
  compact?: boolean;
  href?: string;
  dataError?: string;
};

// Key the entire editor, including pending requests, to the owner and visible context.
export function StudyGoalPanel(props: StudyGoalPanelProps) {
  return <GoalEditor key={JSON.stringify([props.userId, goalScopeKey(props.scope), props.contextLabel])} {...props} />;
}

function GoalEditor({ userId, scope, subjects, subjectNames = {}, title, contextLabel, repository, compact, href, dataError }: StudyGoalPanelProps) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const request = useRef<AbortController | null>(null);
  const [value, setValue] = useState("");
  const [target, setTarget] = useState<number | null>(null);
  const [record, setRecord] = useState<StudyGoalRecord | null>(null);
  const [validation, setValidation] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(Boolean(repository));
  const [loaded, setLoaded] = useState(!repository);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState("");
  const [weeklyValue, setWeeklyValue] = useState("");
  const [futureWeeklyScore, setFutureWeeklyScore] = useState<number | undefined>();
  const [weeklyError, setWeeklyError] = useState("");
  const scopeKey = goalScopeKey(scope);
  const focus = (name = "target") => form.current?.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.focus();

  useEffect(() => {
    const abort = new AbortController();
    request.current = abort;
    const timer = setTimeout(async () => {
      if (!repository) { setLoaded(true); setBusy(false); request.current = null; return; }
      setBusy(true); setLoaded(false); setError("");
      try {
        const records = await repository.list(userId, abort.signal);
        if (abort.signal.aborted) return;
        if (records.some((item) => item.userId !== userId)) throw new Error("Владелец целей изменился. Повторите загрузку.");
        const saved = records.find((item) => goalScopeKey(item.scope) === scopeKey) ?? null;
        setRecord(saved); setValue(saved ? String(saved.targetGpa) : ""); setTarget(saved?.targetGpa ?? null); setLoaded(true);
      } catch (cause) {
        if (!abort.signal.aborted) setError(goalError(cause));
      } finally { if (!abort.signal.aborted) { setBusy(false); request.current = null; } }
    }, 0);
    return () => { clearTimeout(timer); abort.abort(); request.current?.abort(); };
  }, [repository, userId, scopeKey, revision]);

  async function mutate(remove: boolean) {
    if (request.current || busy || !loaded) return;
    const parsed = parseGoalInput(value);
    const weeklyScore = parseWeeklyScenario(weeklyValue);
    if (!remove && parsed === null) {
      setValidation("Введите GPA от 0 до 4, не больше двух знаков после запятой или точки."); focus(); return;
    }
    if (!remove && weeklyScore === null) { setWeeklyError("Введите балл от 0 до 100 или оставьте поле пустым для автоматического сценария."); focus("weekly"); return; }
    setValidation(""); setWeeklyError(""); setError(""); setNotice("");
    if (!repository) {
      setTarget(remove ? null : parsed);
      setFutureWeeklyScore(remove ? undefined : weeklyScore ?? undefined);
      if (remove) { setValue(""); setWeeklyValue(""); setNotice("Черновик удалён."); focus(); }
      return;
    }
    const abort = new AbortController(); request.current = abort; setBusy(true);
    try {
      if (remove) {
        if (record) await repository.remove(userId, record.id, abort.signal);
      } else {
        const saved = await repository.save(userId, { scope, targetGpa: parsed! }, abort.signal);
        if (saved.userId !== userId || goalScopeKey(saved.scope) !== scopeKey) throw new Error("Ответ относится к другой цели. Повторите загрузку.");
      }
      if (abort.signal.aborted) return;
      const records = await repository.list(userId, abort.signal);
      if (abort.signal.aborted) return;
      if (records.some((item) => item.userId !== userId)) throw new Error("Владелец целей изменился. Повторите загрузку.");
      const saved = records.find((item) => goalScopeKey(item.scope) === scopeKey) ?? null;
      if (remove ? saved !== null : saved?.targetGpa !== parsed) throw new Error("Не удалось подтвердить изменение цели. Повторите загрузку.");
      setRecord(saved); setTarget(saved?.targetGpa ?? null); setValue(saved ? String(saved.targetGpa) : "");
      setFutureWeeklyScore(remove ? undefined : weeklyScore ?? undefined);
      setNotice(remove ? "Цель удалена." : "Цель сохранена и перечитана.");
      if (remove) { setWeeklyValue(""); focus(); }
    } catch (cause) {
      if (!abort.signal.aborted) { setError(goalError(cause)); setLoaded(false); }
    } finally { if (!abort.signal.aborted) { setBusy(false); request.current = null; } }
  }

  const dirty = target !== null && (parseGoalInput(value) !== target || parseWeeklyScenario(weeklyValue) !== futureWeeklyScore);
  let result: ReturnType<typeof calculateSubjectGoal> | ReturnType<typeof calculateSemesterGoal> | null = null;
  let calculationError = dataError ?? "";
  if (target !== null && !calculationError) {
    try {
      const subject = subjects[0];
      result = scope.kind === "subject" && subject?.kind === "weekly"
        ? calculateSubjectGoal({ targetGpa: target, gradebook: subject.gradebook, futureWeeklyScore })
        : calculateSemesterGoal({ targetGpa: target, subjects: subjects.map((item) => item.kind === "weekly" ? { ...item, futureWeeklyScore } : item) });
    } catch (cause) { calculationError = goalError(cause); }
  }
  const status = result ? goalStatusText[result.status] : null;
  const subjectResult = result && "scenario" in result ? result : null;
  const semesterResult = result && "totalCredits" in result ? result : null;
  const complete = (subjectResult !== null && subjectResult.actual !== null) || (semesterResult !== null && semesterResult.actualGpa !== null);

  function submit(event: FormEvent) { event.preventDefault(); void mutate(false); }
  return <Card className="min-w-0 space-y-4" >
    <div className="space-y-1"><h2 className="break-words text-lg font-semibold">{title}</h2><p className="break-words text-sm text-muted">{contextLabel}</p></div>
    {!repository && <p className="text-sm font-semibold">Черновик, не сохранён. Действует только на этой странице; после перехода или входа не восстанавливается.</p>}
    {busy && <p role="status">Загружаем или обновляем цель…</p>}
    {error && <div className="space-y-2"><p role="alert">{error}</p><Button variant="secondary" disabled={busy} onClick={() => { setNotice(""); setRevision((n) => n + 1); }}>Повторить загрузку цели</Button></div>}
    <form ref={form} onSubmit={submit} noValidate className="space-y-3">
      <Field htmlFor={id} label="Цель GPA · от 0 до 4" error={validation} hint="До двух десятичных знаков. Например, 3,40.">
        <Input id={id} name="target" inputMode="decimal" value={value} disabled={busy || !loaded} aria-invalid={Boolean(validation)} aria-describedby={`${id}-hint${validation ? ` ${id}-error` : ""}`}
          onChange={(event) => { setValue(event.target.value); setValidation(""); setNotice(""); }} />
      </Field>
      {subjects.some((item) => item.kind === "weekly") && <details open={Boolean(weeklyError) || undefined}><summary className="cursor-pointer text-sm font-medium">Изменить сценарий будущих недель</summary><div className="mt-3">
        <Field htmlFor={`${id}-weekly`} label="Предполагаемый балл неизвестных недель · 0–100" error={weeklyError} hint="Временное допущение для всех неизвестных недельных баллов выбранных предметов. Не сохраняется после перехода или входа. Пустое поле — автоматический сценарий.">
          <Input id={`${id}-weekly`} name="weekly" inputMode="decimal" value={weeklyValue} disabled={busy || !loaded} aria-invalid={Boolean(weeklyError)} aria-describedby={`${id}-weekly-hint${weeklyError ? ` ${id}-weekly-error` : ""}`} onChange={(event) => { setWeeklyValue(event.target.value); setWeeklyError(""); }} />
        </Field></div></details>}
      <div className="flex flex-wrap gap-2"><Button type="submit" disabled={busy || !loaded}>{repository ? "Сохранить цель" : "Рассчитать цель"}</Button>
        <Button variant="secondary" disabled={busy || !loaded || (target === null && value === "")} onClick={() => void mutate(true)}>{repository ? "Удалить цель" : "Удалить черновик"}</Button></div>
    </form>
    {notice && <p role="status">{notice}</p>}
    {dirty && <p role="status" className="text-sm">Ввод изменён. Ниже предыдущий расчёт для GPA {target?.toFixed(2)}; примените новую цель и сценарий кнопкой.</p>}
    {calculationError && <p role="alert">{calculationError}</p>}
    {!target && target !== 0 && !busy && !error && <p className="text-sm text-muted">Цель ещё не задана. Введите желаемый GPA для расчёта.</p>}
    {result && status && <div className="space-y-4" aria-live="polite">
      <div><h3 className="font-semibold">{status.title}</h3><p className="mt-1 text-sm leading-6 text-muted">{status.description}</p></div>
      {complete && <p className="text-sm">Нет оставшихся изменяемых значений: все результаты сохранены.</p>}
      <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
        <Metric label="Фактический итог" value={subjectResult ? outcomeText(subjectResult.actual) : gpa(semesterResult?.actualGpa)} />
        <Metric label="Автоматический прогноз" value={subjectResult ? outcomeText(subjectResult.forecast) : gpa(semesterResult?.forecastGpa)} />
        <Metric label="Максимум при 100 во всех неизвестных полях" value={subjectResult ? outcomeText(subjectResult.bestPossible) : gpa(semesterResult?.bestPossibleGpa)} />
        <Metric label="Максимум при текущем недельном сценарии" value={subjectResult ? outcomeText(subjectResult.scenarioMaximum) : gpa(semesterResult?.scenarioMaximumGpa)} />
      </dl>
      {subjectResult && <><p className="text-sm">Минимальный итоговый балл для цели: <strong>{subjectResult.requiredFinalScore} из 100</strong>.</p><Scenario result={subjectResult} /></>}
      {semesterResult && scope.kind === "subject" && <p className="text-sm">Минимальный итоговый балл для цели: <strong>{minimumScoreForGoal(result.targetGpa)} из 100</strong>. Завершённый предмет участвует с сохранённой буквенной оценкой.</p>}
      {semesterResult && scope.kind === "semester" && <p className="text-sm">В расчёте все {semesterResult.subjectCount} предм. · {semesterResult.totalCredits} кр. Учтены сохранённые кредиты, включая незавершённые предметы.</p>}
      {semesterResult && semesterResult.unavailableSubjectIds.length > 0 && <p className="break-words text-sm">Нет недельной основы: {semesterResult.unavailableSubjectIds.map((key) => subjectNames[key] ?? key).join(", ")}.</p>}
      {subjectResult?.plan && <Plan plan={subjectResult.plan} />}
      {semesterResult?.plan && <>
        <p className="text-sm font-semibold">GPA совместного плана: {semesterResult.plan.gpa.toFixed(2)}. {semesterResult.plan.commonRequiredScore === null ? "Новых РК и сессий нет; нужны указанные недельные результаты." : `Общий балл неизвестных РК и сессий: ${semesterResult.plan.commonRequiredScore}.`}</p>
        <details open={!compact}><summary className="cursor-pointer text-sm font-semibold">План по предметам</summary><ul className="mt-3 space-y-4">{semesterResult.plan.subjects.map((item) => <li key={item.subjectId} className="min-w-0 rounded-lg border border-border p-3"><h4 className="break-words font-semibold">{subjectNames[item.subjectId] ?? item.subjectId}</h4>{item.plan ? <Plan plan={item.plan} /> : <p className="text-sm">Завершён: {outcomeText(item.outcome)}. Результат фиксирован.</p>}</li>)}</ul></details>
      </>}
      {semesterResult && !complete && subjects.some((item) => item.kind === "weekly") && <details><summary className="cursor-pointer text-sm">Недельная основа предметов</summary><ul className="mt-3 space-y-3">{subjects.map((item) => item.kind === "weekly" ? <li key={item.id}><p className="break-words font-medium">{subjectNames[item.id] ?? item.id}</p><SubjectScenario subject={item} target={target!} futureWeeklyScore={futureWeeklyScore} /></li> : null)}</ul></details>}
    </div>}
    <details className="text-sm"><summary className="cursor-pointer font-medium">Условия расчёта цели</summary><p className="mt-2 leading-6 text-muted">Сохранённые факты доступны только для чтения. Неизвестные баллы ограничены 0–100. Всего 15 недель: 7 + 8, отдельные РК и сессия; веса периодов и сессии — 30% / 30% / 40%. GPA имеет дискретные буквенные эквиваленты: результат может быть выше заданной цели. План задаёт один достаточный набор одновременных баллов, а не независимые минимумы каждого поля. Цель не записывает оценки, не меняет автоматический прогноз и не даёт XP или coin.</p></details>
    {href && <Link href={href} className="inline-block text-sm font-semibold underline underline-offset-4">Все цели выбранного семестра</Link>}
  </Card>;
}

function goalError(cause: unknown) { return cause instanceof Error ? cause.message : "Не удалось получить или изменить цель. Повторите запрос."; }
function gpa(value: number | null | undefined) { return value == null ? "Нет данных" : `GPA ${value.toFixed(2)}`; }
function outcomeText(value: GoalOutcome | null) { return value ? `${value.score === null ? "" : `${value.score} из 100 · `}${value.grade} · GPA ${value.gpa.toFixed(2)}` : "Нет данных"; }
function Metric({ label, value }: { label: string; value: string }) { return <div className="min-w-0"><dt className="text-muted">{label}</dt><dd className="mt-1 break-words font-medium">{value}</dd></div>; }
function Scenario({ result }: { result: SubjectGoalResult }) {
  const basis = { actual_weeks: "Все недельные баллы сохранены", trend_last_8: "Тренд последних восьми полных недель", specified_average: "Явный временный сценарий будущих недель", unavailable: "Недельная основа отсутствует" }[result.scenario.basis];
  return <p className="text-sm leading-6 text-muted">{basis}{result.scenario.specifiedWeeklyScore !== null ? ` · ${result.scenario.specifiedWeeklyScore} из 100 (не сохраняется)` : ""}. Полных недель: {result.scenario.observedWeeks} из 15; неизвестных недельных баллов: {result.scenario.unknownWeeklyMarks}.{result.scenario.observedWeeks > 0 && result.scenario.observedWeeks < 4 ? " Мало наблюдений; надёжность прогноза низкая." : ""}</p>;
}
function SubjectScenario({ subject, target, futureWeeklyScore }: { subject: Extract<SemesterGoalSubject, { kind: "weekly" }>; target: number; futureWeeklyScore?: number }) {
  let result: SubjectGoalResult | null = null;
  try { result = calculateSubjectGoal({ targetGpa: target, gradebook: subject.gradebook, futureWeeklyScore }); }
  catch { /* The parent panel reports invalid gradebooks. */ }
  return result ? <Scenario result={result} /> : <p className="text-sm">Недельные данные некорректны.</p>;
}
function Plan({ plan }: { plan: GoalPlan }) {
  return <div className="mt-3 space-y-3 text-sm">
    <p>{plan.commonRequiredScore === null ? "Все РК и сессия уже сохранены. Остаются только неизвестные недельные баллы." : `Минимальный общий целый балл неизвестных РК и сессии: ${plan.commonRequiredScore}. Рекомендации выполняются вместе.`}</p>
    <dl className="grid gap-3 sm:grid-cols-3">{(["rk1", "rk2", "exam"] as const).map((key) => <Metric key={key} label={`${{ rk1: "РК1", rk2: "РК2", exam: "Сессия" }[key]} · ${plan.assessments[key].source === "saved" ? "сохранено" : "рекомендация"}`} value={`${plan.assessments[key].score} из 100`} />)}</dl>
    <p>Итог плана: {outcomeText(plan.outcome)}</p>
  </div>;
}

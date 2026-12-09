"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Button, Card, Field, Input } from "@/components/ui";
import { dataErrorMessage, SessionExpiredError } from "@/lib/data/errors";
import type { StudentResult } from "@/lib/data/student";
import { forecastSubject } from "@/lib/learning-analytics";
import { readWeeklyAssessment, saveWeeklyAssessment, type WeeklyAssessmentInput, type WeeklyGradebook } from "@/lib/data/weekly-assessments";
import { calculateWeeklyAssessment, type ScoreSummary, type WeeklyCategory } from "@/lib/weekly-grading";
import { gradePoints } from "./integration-adapter";
import { WeeklyGradeTable } from "./weekly-grade-table";
import { WeeklyProgress } from "./weekly-progress";
import type { StudyGoalRepository } from "@/lib/data/study-goal-contract";
import { StudyGoalPanel } from "./study-goal-panel";

function historicalAssessment(result: StudentResult) {
  return [result.grade, result.final_score, result.rk1, result.rk2, result.exam, result.legacy_rk1, result.legacy_rk2,
    result.practice_rk1, result.srsp_rk1, result.practice_rk2, result.srsp_rk2].some((value) => value !== null && value !== undefined);
}

export function SupabaseAssessment(props: { result: StudentResult; onSaved: () => Promise<void>; userId?: string; goalRepository?: StudyGoalRepository }) {
  return <WeeklyAssessmentEditor key={props.result.id ?? "missing-subject"} {...props} />;
}

function WeeklyAssessmentEditor({ result, onSaved, userId, goalRepository }: {
  result: StudentResult; onSaved: () => Promise<void>; userId?: string; goalRepository?: StudyGoalRepository;
}) {
  const [book, setBook] = useState<WeeklyGradebook | null>(null);
  const [draft, setDraft] = useState<WeeklyAssessmentInput | null>(null);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const alive = useRef(false);
  const inFlight = useRef(false);
  const operation = useRef<AbortController | null>(null);
  const legacy = historicalAssessment(result);

  useEffect(() => {
    let active = true;
    alive.current = true;
    const abort = new AbortController();
    async function load() {
      setLoading(true); setError("");
      try {
        if (!result.id) throw new Error("Missing personal subject");
        const loaded = await readWeeklyAssessment(result.id, abort.signal);
        if (active) { setBook(loaded); setDraft(loaded); setEditing(loaded.enabled || !legacy); }
      } catch (cause) {
        if (active) { setBook(null); setDraft(null); setError(dataErrorMessage(cause)); }
      } finally { if (active) setLoading(false); }
    }
    const timer = setTimeout(() => { void load(); }, 0);
    return () => {
      active = false; alive.current = false;
      clearTimeout(timer); abort.abort(); operation.current?.abort();
    };
  }, [result.id, legacy, revision]);

  function setWeek(week: number, category: WeeklyCategory, value: number | null) {
    setDraft((current) => current && { ...current, weeks: current.weeks.map((row) =>
      row.week_number === week ? { ...row, [category]: value } : row) });
    setMessage("");
  }

  function setStandalone(key: "rk1" | "rk2" | "exam", value: number | null) {
    setDraft((current) => current && { ...current, [key]: value });
    setMessage("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || loading || !result.id || !draft || !editing) return;
    inFlight.current = true;
    const abort = new AbortController();
    operation.current = abort;
    setBusy(true); setError(""); setMessage("");
    let confirmed = false;
    try {
      const saved = await saveWeeklyAssessment(result.id, draft, abort.signal);
      if (!alive.current || abort.signal.aborted) return;
      setBook(saved); setDraft(saved); setEditing(true);
      confirmed = true;
      await onSaved();
      if (alive.current) setMessage("Недельная ведомость сохранена. Итог и автоматический прогноз обновлены.");
    } catch (cause) {
      if (alive.current && !abort.signal.aborted) {
        if (cause instanceof SessionExpiredError) { setBook(null); setDraft(null); }
        setError(confirmed ? "Данные сохранены, но общую сводку обновить не удалось. Обновите страницу." : dataErrorMessage(cause));
      }
    } finally {
      if (operation.current === abort) { operation.current = null; inFlight.current = false; }
      if (alive.current) setBusy(false);
    }
  }

  const preview = draft ? calculateWeeklyAssessment(draft.weeks, draft.rk1, draft.rk2, draft.exam) : null;
  const savedProgress = book?.enabled ? calculateWeeklyAssessment(book.weeks, book.rk1, book.rk2, book.exam).weekly : [];
  const automaticForecast = book?.enabled ? forecastSubject(book.weeks, book.rk1, book.rk2, book.exam) : null;

  return <div className="min-w-0 space-y-6">
    {loading && <p role="status">Загружаем недельную ведомость…</p>}
    {error && <Card className="space-y-3">
      <p role="alert">{error}</p>
      {!book && <Button variant="secondary" disabled={busy || loading} onClick={() => setRevision((value) => value + 1)}>Повторить подключение</Button>}
      <Link href="/login" className="ml-3 text-sm underline">Войти снова</Link>
    </Card>}
    {book && !loading && !editing && <Card className="space-y-4">
      <h2 className="text-lg font-semibold">Ранее сохранённая ведомость</h2>
      <p>Итог предмета — {result.final_score ?? "—"} · {result.grade ?? "без оценки"}{result.grade && " · GPA " + gradePoints[result.grade].toFixed(2)}</p>
      <dl className="grid gap-3 sm:grid-cols-3">
        <div><dt className="text-sm text-muted">Прежний РК1</dt><dd className="mt-1 font-semibold">{result.rk1 ?? "—"}</dd></div>
        <div><dt className="text-sm text-muted">Прежний РК2</dt><dd className="mt-1 font-semibold">{result.rk2 ?? "—"}</dd></div>
        <div><dt className="text-sm text-muted">Сессия</dt><dd className="mt-1 font-semibold">{result.exam ?? "—"}</dd></div>
        {([
          ["Практика РК1", result.practice_rk1], ["СРСП РК1", result.srsp_rk1],
          ["Практика РК2", result.practice_rk2], ["СРСП РК2", result.srsp_rk2],
          ["Исходный РК1", result.legacy_rk1], ["Исходный РК2", result.legacy_rk2],
        ] as const).filter(([, value]) => value !== null && value !== undefined).map(([label, value]) =>
          <div key={label}><dt className="text-sm text-muted">{label}</dt><dd className="mt-1 font-semibold">{value}</dd></div>)}
      </dl>
      <p className="text-sm leading-6 text-muted">Для прежних баллов недельная история не восстанавливается. После сохранения новой ведомости итог будет рассчитываться по её данным. Пока новые данные неполные, новый итог не определён.</p>
      <Button disabled={busy} onClick={() => { setEditing(true); setMessage(""); }}>Начать недельную ведомость</Button>
    </Card>}
    {book && draft && preview && editing && !loading && <Card className="min-w-0 [&_[role=region]]:relative">
      <form method="post" className="space-y-6" onSubmit={(event) => { void save(event); }}>
        <div className="space-y-2">
          <h2 className="text-lg font-semibold">Недельная ведомость · 15 недель</h2>
          <p className="text-sm leading-6 text-muted">Каждую неделю заполните лекции, практику и СРСП баллами от 0 до 100. Пустое поле означает неизвестный балл. Ноль — известный результат и участвует в среднем.</p>
          <p className="text-xs leading-5 text-muted">Значения ниже — предпросмотр. Изменения применяются кнопкой сохранения.</p>
        </div>
        {([
          { period: "period1", rk: "rk1", label: "Первый период · недели 1–7", prefix: "weekly-first", start: 0, count: 7, rkLabel: "РК1" },
          { period: "period2", rk: "rk2", label: "Второй период · недели 8–15", prefix: "weekly-second", start: 7, count: 8, rkLabel: "РК2" },
        ] as const).map((half) => <section key={half.period} aria-labelledby={half.prefix + "-heading"} className="min-w-0 space-y-5 rounded-xl border border-border p-4">
          <h3 id={half.prefix + "-heading"} className="font-semibold">{half.label}</h3>
          <WeeklyGradeTable label={half.label} idPrefix={half.prefix} weeks={draft.weeks.slice(half.start, half.start + half.count)}
            summaries={preview.weekly} disabled={busy} onChange={setWeek} />
          <PeriodMeans summary={preview[half.period]} weekCount={half.count} />
          <StandaloneScoreField name={half.rk} label={half.rkLabel + " · отдельный балл"} value={draft[half.rk]}
            summary={preview.standalone[half.rk]} disabled={busy} onChange={(value) => setStandalone(half.rk, value)} />
          <dl className="rounded-lg bg-surface-muted p-4 text-sm">
            <ScoreLine label={"Итог периода · среднее недельного результата и " + half.rkLabel} score={preview[half.period].half} />
          </dl>
        </section>)}
        <section aria-labelledby="weekly-session-heading" className="space-y-4 rounded-xl border border-border p-4">
          <h3 id="weekly-session-heading" className="font-semibold">Сессия</h3>
          <StandaloneScoreField name="exam" label="Сессия · отдельный балл" value={draft.exam} summary={preview.standalone.exam}
            disabled={busy} onChange={(value) => setStandalone("exam", value)} />
        </section>
        <div className="space-y-3 rounded-xl border border-border p-4">
          <p className="text-sm leading-6 text-muted">Итог = первый период × 30% + второй период × 30% + сессия × 40%. Для него нужны 45 недельных баллов, отдельные РК1, РК2 и сессия. Первый период содержит 7 недель, второй — 8; каждый сохраняет вес 30%. Промежуточные значения не округляются при расчёте.</p>
          <p className="font-semibold">Предпросмотр итога — {preview.final_score === null ? "недостаточно данных" : preview.final_score + " из 100 · " + preview.grade + " · GPA " + preview.grade_points?.toFixed(2)}</p>
          <p className="text-sm">Сохранённый недельный итог — {book.final_score ?? "—"}{book.grade && " · " + book.grade + " · GPA " + book.grade_points?.toFixed(2)}</p>
        </div>
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy}>{busy ? "Сохраняем…" : "Сохранить недельную ведомость"}</Button>
          {!book.enabled && legacy && <Button variant="secondary" disabled={busy} onClick={() => { setEditing(false); setDraft(book); setMessage(""); }}>Вернуться к прежнему результату</Button>}
        </div>
      </form>
    </Card>}
    {book && !loading && <WeeklyProgress weeks={savedProgress} />}
    <Card className="space-y-3"><h2 className="text-lg font-semibold">Автоматический прогноз итога</h2>
      <p className="text-2xl font-semibold">{automaticForecast ? `${automaticForecast.score} из 100 · ${automaticForecast.grade} · GPA ${automaticForecast.gpa.toFixed(2)}` : "Недостаточно сохранённых данных"}</p>
      <p className="text-sm leading-6 text-muted">Прогноз учитывает последние восемь полностью заполненных недель. Наклон тренда ослаблен до 60%, ограничен четырьмя баллами за неделю и четырьмя неделями вперёд. Неизвестные РК и сессия оцениваются по этой траектории; известные баллы сохраняются. Это предположение, а не оценка из ведомости.</p>
      {automaticForecast && <p className="text-sm text-muted">Заполнено недель: {automaticForecast.observedWeeks} из 15. {automaticForecast.observedWeeks < 4 ? "Мало данных: при одной неделе предполагается сохранение её результата." : "При изменении сохранённых баллов прогноз пересчитывается."}</p>}
    </Card>
    {book && userId && result.id && <StudyGoalPanel userId={userId} repository={goalRepository}
      scope={{ kind: "subject", studentSubjectId: result.id }} title="Цель GPA предмета"
      contextLabel={`${result.title} · ${result.academic_year} · семестр ${result.semester}`}
      subjects={[!book.enabled && result.grade ? { id: result.id, credits: result.credits ?? 0, kind: "completed", grade: result.grade }
        : { id: result.id, credits: result.credits ?? 0, kind: "weekly", gradebook: book }]}
      href={`/progress/goals?year=${encodeURIComponent(result.academic_year ?? "")}&semester=${result.semester ?? 1}`} />}
    {message && <p role="status">{message}</p>}
  </div>;
}

function PeriodMeans({ summary, weekCount }: {
  summary: ReturnType<typeof calculateWeeklyAssessment>["period1"];
  weekCount: number;
}) {
  return <dl className="grid gap-3 text-sm sm:grid-cols-2">
      <ScoreLine label={`Среднее лекций · ${weekCount} баллов`} score={summary.lecture} />
      <ScoreLine label={`Среднее практики · ${weekCount} баллов`} score={summary.practice} />
      <ScoreLine label={`Среднее СРСП · ${weekCount} баллов`} score={summary.srsp} />
      <ScoreLine label={`Среднее недельных баллов · количество: ${weekCount * 3}`} score={summary.overall} />
    </dl>;
}

function StandaloneScoreField({ name, label, value, summary, disabled, onChange }: {
  name: "rk1" | "rk2" | "exam"; label: string; value: number | null; summary: ScoreSummary; disabled: boolean;
  onChange: (value: number | null) => void;
}) {
  return <div className="max-w-sm space-y-2">
    <Field htmlFor={"weekly-" + name} label={label}>
      <Input id={"weekly-" + name} name={name} type="number" min={0} max={100} step="any" inputMode="decimal" value={value ?? ""}
        disabled={disabled} onChange={(event) => onChange(event.target.value === "" ? null : Number(event.target.value))} />
    </Field>
    <p className="text-sm text-muted">GPA — {summary.grade_points?.toFixed(2) ?? "—"}{summary.grade && " · " + summary.grade}</p>
  </div>;
}

function ScoreLine({ label, score }: { label: string; score: ScoreSummary }) {
  return <div><dt className="text-muted">{label}</dt><dd className="mt-1 font-medium tabular-nums">
    {score.average === null ? "Недостаточно данных" : score.average.toFixed(2) + " из 100 · GPA " + score.grade_points?.toFixed(2)}
  </dd></div>;
}

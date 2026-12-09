"use client";

import Link from "next/link";
import { useState } from "react";
import { Badge, Card, Field, Select } from "@/components/ui";
import { aggregateLearning, analyzeSubject, type LearningSubject, type SubjectLearning } from "@/lib/learning-analytics";
import type { ProgressBook, ProgressWeek } from "@/lib/weekly-progress";
import { earnsCredits } from "./integration-adapter";
import { WeeklyGpaOverview } from "./weekly-gpa-overview";
import { SubjectListFilters } from "./subject-list-filters";
import { FIRST_PERIOD_WEEKS, WEEK_COUNT } from "@/lib/weekly-grading";
import type { StudyGoalRepository } from "@/lib/data/study-goal-contract";
import { StudyGoalPanel } from "./study-goal-panel";
import { goalSubjects } from "./study-goal-ui";

export function LearningOverview({ subjects, books, weeks, year, pathname, userId, goalRepository, yearLabel = year, initialSemester, goalDataError }: {
  subjects: LearningSubject[]; books: ProgressBook[]; weeks: ProgressWeek[]; year: string; pathname: string;
  userId?: string; goalRepository?: StudyGoalRepository; yearLabel?: string; initialSemester?: number; goalDataError?: string;
}) {
  const semesters = [...new Set(subjects.map((subject) => subject.semester))].sort((a,b) => a-b);
  const [chosenSemester, setSemester] = useState<number | null>(initialSemester ?? null);
  const [chosenWeek, setWeek] = useState<number | null>(null);
  const observedSemesters = semesters.filter((number) => subjects.some((subject) => subject.semester === number && weeks.some((row) => row.student_subject_id === subject.id && [row.lecture,row.practice,row.srsp].some((mark) => mark !== null))));
  const month = Number(new Intl.DateTimeFormat("en", { timeZone: "Asia/Almaty", month: "numeric" }).format(new Date()));
  const parity = month >= 8 ? 1 : 0;
  const defaultSemester = observedSemesters.at(-1) ?? semesters.filter((number) => number % 2 === parity).at(-1) ?? semesters[0] ?? 1;
  const semester = chosenSemester !== null && semesters.includes(chosenSemester) ? chosenSemester : defaultSemester;
  const activeIds = subjects.filter((subject) => subject.semester === semester).map((subject) => subject.id);
  const activeWeeks = weeks.filter((row) => activeIds.includes(row.student_subject_id));
  const second = books.some((book) => activeIds.includes(book.student_subject_id) && book.rk1 !== null) || activeWeeks.some((row) => row.week_number > FIRST_PERIOD_WEEKS && [row.lecture,row.practice,row.srsp].some((mark) => mark !== null));
  const start = second ? FIRST_PERIOD_WEEKS + 1 : 1;
  const defaultWeek = Math.max(start, ...activeWeeks.filter((row) => row.week_number >= start && [row.lecture,row.practice,row.srsp].some((mark) => mark !== null)).map((row) => row.week_number));
  const week = Math.max(1, Math.min(WEEK_COUNT, chosenWeek ?? defaultWeek));
  const analyses = subjects.map((subject) => analyzeSubject(subject, books.find((book) => book.student_subject_id === subject.id), weeks, subject.semester === semester ? week : undefined));
  const visible = analyses.filter((item) => item.subject.semester === semester);
  const yearSummary = aggregateLearning(analyses);
  const termSummary = aggregateLearning(visible);
  const sorted = [...visible].sort((a,b) => (a.current.grade_points ?? Infinity) - (b.current.grade_points ?? Infinity) || a.subject.title.localeCompare(b.subject.title));
  const progress = pathname.startsWith("/progress");

  return <div className="space-y-6">
    <Card className="grid gap-4 sm:grid-cols-2">
      <Field label="Семестр" htmlFor="learning-semester"><Select id="learning-semester" value={semester} disabled={!semesters.length} onChange={(event) => { setSemester(Number(event.target.value)); setWeek(null); }}>
        {(semesters.length ? semesters : [1]).map((number) => <option key={number} value={number}>{Math.ceil(number/2)} курс · {(number-1)%2+1} семестр</option>)}
      </Select></Field>
      <Field label="Текущая неделя" htmlFor="learning-week"><Select id="learning-week" value={week} onChange={(event) => setWeek(Number(event.target.value))}>
        {Array.from({length:WEEK_COUNT},(_,i) => <option key={i+1} value={i+1}>Неделя {i+1}</option>)}
      </Select></Field>
    </Card>
    {progress ? <div className="grid gap-4 md:grid-cols-3">
      <ResultCard title="GPA за учебный год" value={yearSummary.actual.gpa} forecast={yearSummary.forecast.gpa} summary={yearSummary} />
      <ResultCard title="GPA за семестр" value={termSummary.actual.gpa} forecast={termSummary.forecast.gpa} summary={termSummary} />
      <Card className="space-y-3"><h2 className="text-sm text-muted">Текущий GPA последней заполненной недели</h2><p className="text-3xl font-semibold">{termSummary.latest.gpa?.toFixed(2) ?? "—"}</p><p className="text-xs text-muted">{termSummary.latestWeek === null ? "Нет полной тройки баллов." : `Неделя ${termSummary.latestWeek} · ${termSummary.latest.subjects} предм. · ${termSummary.latest.credits} кр.`}</p></Card>
    </div> : pathname === "/dashboard" ? <div className="grid gap-4 md:grid-cols-3">
      <Card className="space-y-3"><h2 className="text-sm text-muted">Текущий GPA · недели {week > FIRST_PERIOD_WEEKS ? FIRST_PERIOD_WEEKS + 1 : 1}–{week}</h2><p className="text-3xl font-semibold">{termSummary.current.gpa?.toFixed(2) ?? "—"}</p><p className="text-xs text-muted">Накопленный средний с начала периода: {termSummary.current.subjects} предм. · {termSummary.current.credits} кр. После РК1 начинается новый период 8–15.</p></Card>
      <Card className="space-y-3"><h2 className="text-sm text-muted">Автопрогноз GPA к концу семестра</h2><p className="text-3xl font-semibold">{termSummary.forecast.gpa?.toFixed(2) ?? "—"}</p><Coverage summary={termSummary} /></Card>
      <Card className="space-y-3"><h2 className="text-sm text-muted">Освоено кредитов за год</h2><p className="text-3xl font-semibold">{subjects.filter((subject) => earnsCredits(subject.grade)).reduce((sum,subject) => sum+subject.credits,0)}</p><p className="text-xs text-muted">Только завершённые предметы с проходной итоговой оценкой.</p></Card>
    </div> : null}
    {userId && year && (pathname === "/dashboard" || pathname === "/progress") && <StudyGoalPanel
      userId={userId} repository={goalRepository} scope={{ kind: "semester", academicYearId: year, semester }}
      title="Цель GPA семестра" contextLabel={`${yearLabel} · семестр ${semester}`} compact dataError={goalDataError}
      subjects={goalSubjects(subjects.filter((item) => item.semester === semester), books, weeks)}
      subjectNames={Object.fromEntries(subjects.map((item) => [item.id, item.title]))}
      href={`/progress/goals?year=${encodeURIComponent(year)}&semester=${semester}`} />}
    {pathname === "/dashboard" && <Card className="space-y-4"><h2 className="text-lg font-semibold">Предметы, которым нужно внимание</h2>
      {sorted.some((item) => item.current.grade_points !== null) ? <ul className="space-y-4">{sorted.filter((item) => item.current.grade_points !== null).slice(0,3).map((item) => <li key={item.subject.id}>
        <Link href={`/subjects/${item.subject.id}?year=${year}`} className="break-words font-semibold underline underline-offset-4">{item.subject.title} · GPA {item.current.grade_points!.toFixed(2)}</Link><p className="mt-1 text-sm text-muted">{item.recommendation}</p>
      </li>)}</ul> : <p className="text-sm text-muted">Заполните недельные баллы: рекомендации появятся по вашим результатам.</p>}
    </Card>}
    {progress && <>
      <Card className="space-y-3"><h2 className="text-lg font-semibold">История по семестрам</h2>{semesters.map((number) => { const summary = aggregateLearning(analyses.filter((item) => item.subject.semester === number)); return <p key={number} className="text-sm">Семестр {number}: GPA {summary.actual.gpa?.toFixed(2) ?? "—"} · автопрогноз {summary.forecast.gpa?.toFixed(2) ?? "—"}</p>; })}{!semesters.length && <p className="text-sm text-muted">Сохранённых предметов за этот год нет.</p>}</Card>
      <WeeklyGpaOverview subjects={subjects} books={books} weeks={weeks} />
    </>}
    <Card className="space-y-4"><h2 className="text-lg font-semibold">Предметы · {year}</h2>
      <p className="text-sm text-muted">Текущий GPA — накопленный результат выбранной половины до недели {week}. Вначале предметы с меньшим GPA; итоговая оценка показана отдельно.</p>
      {sorted.length ? <SubjectListFilters subjects={sorted.map((item) => ({ ...item, title:item.subject.title, grade:item.subject.grade }))}>{(filtered) => <SubjectCards items={filtered} year={year} />}</SubjectListFilters> : <p className="text-sm text-muted">В этом семестре нет личных предметов. Опубликованный план группы появится автоматически; обратитесь к администратору, если он не заполнен.</p>}
    </Card>
    <Card className="space-y-2"><h2 className="font-semibold">Как строится автоматический прогноз</h2><p className="text-sm leading-6 text-muted">Используем последние восемь полностью заполненных недель и ограниченный тренд. При одной неделе предполагается стабильный результат, надёжность низкая. Неизвестные РК и сессия оцениваются по траектории, известные баллы сохраняются. Прогноз не меняет оценки. За год объединяются фактические итоги завершённых предметов и прогнозы остальных; несуществующий план следующего семестра не выдумывается.</p></Card>
  </div>;
}

function Coverage({summary}:{summary:ReturnType<typeof aggregateLearning>}) {
  return <p className="text-xs leading-5 text-muted">Охват: {summary.forecast.subjects} из {summary.totalSubjects} сохранённых предметов · {summary.forecast.credits} из {summary.totalCredits} кр. Предметы без недельных данных не прогнозируются; другие семестры без плана не включены.</p>;
}
function ResultCard({title,value,forecast,summary}:{title:string;value:number|null;forecast:number|null;summary:ReturnType<typeof aggregateLearning>}) {
  return <Card className="space-y-3"><h2 className="text-sm text-muted">{title}</h2><p className="text-3xl font-semibold">{value?.toFixed(2) ?? "—"}</p><p className="text-sm">Автопрогноз: <strong>{forecast?.toFixed(2) ?? "—"}</strong></p><Coverage summary={summary} /></Card>;
}
function SubjectCards({items,year}:{items:SubjectLearning[];year:string}) {
  return <ul className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">{items.map((item) => <li key={item.subject.id} className="min-w-0">
    <Link href={`/subjects/${item.subject.id}?year=${year}`} className="block h-full rounded-xl border border-border p-4 hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-offset-4">
      <h3 className="break-words font-semibold">{item.subject.title}</h3><p className="mt-2 text-xs text-muted">Семестр {item.subject.semester} · {item.subject.credits} кр.</p>
      <p className="mt-4 text-2xl font-semibold">GPA {item.current.grade_points?.toFixed(2) ?? "—"}</p><p className="mt-1 text-xs text-muted">Недели {item.periodStart}–{item.currentWeek} · заполнено {item.completedPeriodWeeks} из {item.currentWeek-item.periodStart+1}</p>
      <p className="mt-3 text-sm">Автопрогноз итога: {item.subject.grade ? `факт ${item.subject.grade}` : item.forecast ? `${item.forecast.grade} · ${item.forecast.gpa.toFixed(2)}` : "мало данных"}</p>
      {item.forecast && item.forecast.observedWeeks < 4 && <Badge variant="outline" className="mt-2">Мало недельных данных</Badge>}
      <p className="mt-3 text-xs leading-5 text-muted">{item.recommendation}</p>
    </Link>
  </li>)}</ul>;
}

"use client";

import Link from "next/link";
import { useState } from "react";
import { Card, Field, Select } from "@/components/ui";
import type { StudyGoalRepository } from "@/lib/data/study-goal-contract";
import type { LearningSubject } from "@/lib/learning-analytics";
import type { ProgressBook, ProgressWeek } from "@/lib/weekly-progress";
import { StudyGoalPanel } from "./study-goal-panel";
import { goalSubjects } from "./study-goal-ui";

export function StudyGoalsPage({ userId, year, yearLabel = year, subjects, books, weeks, initialSemester, repository, dataError }: {
  userId: string; year: string; yearLabel?: string; subjects: LearningSubject[]; books: ProgressBook[]; weeks: ProgressWeek[];
  initialSemester?: number; repository?: StudyGoalRepository; dataError?: string;
}) {
  const semesters = [...new Set(subjects.map((item) => item.semester))].sort((a, b) => a - b);
  const [chosen, setChosen] = useState(initialSemester);
  const semester = chosen !== undefined && semesters.includes(chosen) ? chosen : semesters[0] ?? 1;
  const visible = subjects.filter((item) => item.semester === semester);
  const inputs = goalSubjects(visible, books, weeks);
  const names = Object.fromEntries(visible.map((item) => [item.id, item.title]));
  const context = `${yearLabel} · семестр ${semester}`;
  function selectSemester(value: number) {
    setChosen(value);
    const url = new URL(window.location.href); url.searchParams.set("semester", String(value));
    window.history.replaceState(null, "", url);
  }
  return <div className="min-w-0 space-y-6">
    <Card className="space-y-4"><h2 className="text-lg font-semibold">Личные учебные цели</h2>
      <p className="text-sm leading-6 text-muted">Цели предметов и семестра независимы. Семестровый план учитывает все личные предметы и их сохранённые кредиты.</p>
      <Field htmlFor="goals-semester" label="Семестр"><Select id="goals-semester" value={semester} disabled={!semesters.length} onChange={(event) => selectSemester(Number(event.target.value))}>
        {(semesters.length ? semesters : [1]).map((number) => <option key={number} value={number}>{Math.ceil(number / 2)} курс · {(number - 1) % 2 + 1} семестр</option>)}
      </Select></Field>
    </Card>
    {!visible.length && <Card><p>В этом учебном году нет личных предметов для цели. Будущий семестр без опубликованного плана не рассчитывается.</p><Link href={`/subjects?year=${encodeURIComponent(year)}`} className="mt-3 inline-block underline">Открыть предметы</Link></Card>}
    {year && <StudyGoalPanel userId={userId} scope={{ kind: "semester", academicYearId: year, semester }} title="Цель GPA семестра" contextLabel={context} subjects={inputs} subjectNames={names} repository={repository} dataError={dataError} />}
    <div className="grid min-w-0 items-start gap-6 lg:grid-cols-2">{visible.map((subject, index) => <section key={`${year}:${semester}:${subject.id}`} className="min-w-0 space-y-2">
      <StudyGoalPanel userId={userId} scope={{ kind: "subject", studentSubjectId: subject.id }} title={`Цель · ${subject.title}`} contextLabel={`${context} · ${subject.credits} кр.`} subjects={[inputs[index]]} subjectNames={names} repository={repository} />
      <Link href={`/subjects/${encodeURIComponent(subject.id)}?year=${encodeURIComponent(year)}&semester=${semester}`} className="block max-w-full break-words text-sm underline">Ведомость · {subject.title}</Link>
    </section>)}</div>
  </div>;
}

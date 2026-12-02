"use client";

import { useState } from "react";
import { Card, Field, Select } from "@/components/ui";
import type { ProgressBook, ProgressWeek } from "@/lib/weekly-progress";
import { calculateWeeklyProgress, type ProgressSubject } from "@/lib/weekly-progress";

export function WeeklyGpaOverview({ subjects, books, weeks }: { subjects: ProgressSubject[]; books: ProgressBook[]; weeks: ProgressWeek[] }) {
  const semesters = [...new Set(subjects.map((subject) => subject.semester))].sort((a, b) => a - b);
  const [selectedSemester, setSemester] = useState<number | null>(null);
  const semester = selectedSemester !== null && semesters.includes(selectedSemester) ? selectedSemester : semesters[0] ?? 1;
  const points = calculateWeeklyProgress(subjects, books, weeks, semester);
  return <Card className="min-w-0 space-y-4">
    <h2 className="text-lg font-semibold">GPA по неделям</h2>
    <p className="text-sm leading-6 text-muted">Для каждой недели — GPA заполненных предметов с учётом их сохранённых кредитов. РК и сессия показаны отдельно. Покрытие меняется по мере ввода баллов; это не итоговый GPA семестра.</p>
    {!!semesters.length && <Field label="Семестр прогресса" htmlFor="weekly-progress-semester"><Select id="weekly-progress-semester" value={semester} onChange={(event) => setSemester(Number(event.target.value))}>{semesters.map((number) => <option key={number} value={number}>{Math.ceil(number / 2)} курс · {(number - 1) % 2 + 1} семестр</option>)}</Select></Field>}
    <>
      {!points.some((point) => point.gpa !== null) && <p className="text-sm text-muted">Заполненных недель пока нет. Введите баллы в предметах; неизвестные оценки остаются пустыми.</p>}
      <table className="w-full table-fixed text-sm"><caption className="sr-only">Недельный GPA и количество учтённых предметов и кредитов</caption><thead><tr className="border-b border-border text-left"><th scope="col" className="py-3">Период</th><th scope="col" className="py-3">GPA</th><th scope="col" className="py-3">Учтено</th></tr></thead><tbody>{points.map((point) => <tr key={point.label} className="border-b border-border last:border-0"><th scope="row" className="py-3 text-left font-medium">{point.label}</th><td className="py-3 tabular-nums">{point.gpa?.toFixed(2) ?? "—"}</td><td className="py-3 text-muted">{point.subjects} предм. · {point.credits} кр.</td></tr>)}</tbody></table>
    </>
  </Card>;
}

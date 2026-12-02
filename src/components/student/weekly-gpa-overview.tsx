"use client";

import { useEffect, useState } from "react";
import { Button, Card, Field, Select } from "@/components/ui";
import { readWeeklyProgress } from "@/lib/data/weekly-progress";
import { dataErrorMessage } from "@/lib/data/errors";
import { calculateWeeklyProgress, type ProgressSubject } from "@/lib/weekly-progress";

export function WeeklyGpaOverview({ subjects }: { subjects: ProgressSubject[] }) {
  const semesters = [...new Set(subjects.map((subject) => subject.semester))].sort((a, b) => a - b);
  const [selectedSemester, setSemester] = useState<number | null>(null);
  const semester = selectedSemester !== null && semesters.includes(selectedSemester) ? selectedSemester : semesters[0] ?? 1;
  const [data, setData] = useState<Awaited<ReturnType<typeof readWeeklyProgress>> | null>(null);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const ids = subjects.map((subject) => subject.id).sort().join(",");
  useEffect(() => {
    let active = true;
    void readWeeklyProgress(ids ? ids.split(",") : []).then((value) => {
      if (active) { setData(value); setError(""); }
    }).catch((cause) => { if (active) { setData(null); setError(dataErrorMessage(cause)); } });
    return () => { active = false; };
  }, [ids, revision]);
  const points = data ? calculateWeeklyProgress(subjects, data.books, data.weeks, semester) : [];
  return <Card className="min-w-0 space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">GPA по неделям</h2><Button variant="ghost" onClick={() => { setData(null); setError(""); setRevision((value) => value + 1); }}>Обновить</Button></div>
    <p className="text-sm leading-6 text-muted">Для каждой недели — GPA заполненных предметов с учётом их сохранённых кредитов. РК и сессия показаны отдельно. Покрытие меняется по мере ввода баллов; это не итоговый GPA семестра.</p>
    {!!semesters.length && <Field label="Семестр прогресса" htmlFor="weekly-progress-semester"><Select id="weekly-progress-semester" value={semester} onChange={(event) => setSemester(Number(event.target.value))}>{semesters.map((number) => <option key={number} value={number}>{Math.ceil(number / 2)} курс · {(number - 1) % 2 + 1} семестр</option>)}</Select></Field>}
    {error ? <p role="alert">{error}</p> : !data ? <p role="status">Загружаем недельный прогресс…</p> : <>
      {!points.some((point) => point.gpa !== null) && <p className="text-sm text-muted">Заполненных недель пока нет. Введите баллы в предметах; неизвестные оценки остаются пустыми.</p>}
      <table className="w-full table-fixed text-sm"><caption className="sr-only">Недельный GPA и количество учтённых предметов и кредитов</caption><thead><tr className="border-b border-border text-left"><th scope="col" className="py-3">Период</th><th scope="col" className="py-3">GPA</th><th scope="col" className="py-3">Учтено</th></tr></thead><tbody>{points.map((point) => <tr key={point.label} className="border-b border-border last:border-0"><th scope="row" className="py-3 text-left font-medium">{point.label}</th><td className="py-3 tabular-nums">{point.gpa?.toFixed(2) ?? "—"}</td><td className="py-3 text-muted">{point.subjects} предм. · {point.credits} кр.</td></tr>)}</tbody></table>
    </>}
  </Card>;
}

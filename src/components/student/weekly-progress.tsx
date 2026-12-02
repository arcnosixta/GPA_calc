import { Card } from "@/components/ui";
import type { WeeklySummary } from "@/lib/weekly-grading";

export function WeeklyProgress({ weeks }: { weeks: WeeklySummary[] }) {
  const hasScores = weeks.some((week) => week.grade_points !== null);
  const x = (week: number) => 36 + (week - 1) * 548 / 15;
  const y = (gpa: number) => 180 - gpa * 40;
  const segments: string[] = [];
  let current = "";
  for (const week of weeks) {
    if (week.grade_points === null) { if (current) segments.push(current); current = ""; }
    else current += `${current ? " L" : "M"}${x(week.week_number)},${y(week.grade_points)}`;
  }
  if (current) segments.push(current);

  return <Card className="min-w-0 space-y-4">
    <h2 id="weekly-progress-title" className="text-lg font-semibold">Сохранённый прогресс по неделям</h2>
    <p className="text-sm leading-6 text-muted">Для GPA недели нужны все три балла этой недели. Пробелы означают, что данных ещё недостаточно. График обновляется после сохранения ведомости.</p>
    {!hasScores ? <p className="rounded-lg border border-dashed border-border p-4 text-sm text-muted">Сохранённых полных недель пока нет.</p> : <>
      <div role="region" aria-labelledby="weekly-progress-title" tabIndex={0} className="overflow-x-auto">
        <svg viewBox="0 0 600 220" className="h-auto min-w-[560px] w-full" role="img" aria-label="GPA по сохранённым недельным баллам">
          {[0, 2, 4].map((tick) => <g key={tick} className="text-muted">
            <line x1={36} x2={584} y1={y(tick)} y2={y(tick)} className="stroke-border" />
            <text x={24} y={y(tick) + 4} textAnchor="end" fill="currentColor" fontSize={12}>{tick}</text>
          </g>)}
          {segments.map((path, index) => <path key={index} d={path} fill="none" stroke="currentColor" strokeWidth={2} />)}
          {weeks.map((week) => <g key={week.week_number}>
            <text x={x(week.week_number)} y={203} textAnchor="middle" fill="currentColor" fontSize={11}>{week.week_number}</text>
            {week.grade_points !== null && <circle cx={x(week.week_number)} cy={y(week.grade_points)} r={4} fill="currentColor">
              <title>Неделя {week.week_number}. GPA {week.grade_points.toFixed(2)}</title>
            </circle>}
          </g>)}
        </svg>
      </div>
      <details className="rounded-lg border border-border p-4">
        <summary className="min-h-11 cursor-pointer text-sm font-semibold">Таблица сохранённого прогресса</summary>
        <table className="mt-3 w-full text-left text-sm"><thead><tr><th scope="col" className="py-2">Неделя</th><th scope="col">Балл</th><th scope="col">GPA</th></tr></thead>
          <tbody>{weeks.map((week) => <tr key={week.week_number} className="border-t border-border"><th scope="row" className="py-2 font-medium">{week.week_number}</th><td>{week.average?.toFixed(2) ?? "—"}</td><td>{week.grade_points?.toFixed(2) ?? "—"}</td></tr>)}</tbody>
        </table>
      </details>
    </>}
  </Card>;
}

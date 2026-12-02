import { Input } from "@/components/ui";
import { weeklyCategories, type WeeklyCategory, type WeeklyRow, type WeeklySummary } from "@/lib/weekly-grading";

const labels: Record<WeeklyCategory, string> = { lecture: "Лекции", practice: "Практика", srsp: "СРСП" };

export function WeeklyGradeTable({ weeks, summaries, disabled, onChange, label, idPrefix }: {
  weeks: WeeklyRow[]; summaries: WeeklySummary[]; disabled: boolean; label: string; idPrefix: string;
  onChange: (week: number, category: WeeklyCategory, value: number | null) => void;
}) {
  return <div className="min-w-0 space-y-3">
    <p id={idPrefix + "-scroll-help"} className="text-xs leading-5 text-muted">На узком экране таблица прокручивается внутри блока. С клавиатуры выделите таблицу клавишей Tab и используйте стрелки. Затем Tab переводит к полям.</p>
    <div role="region" aria-label={label} aria-describedby={idPrefix + "-scroll-help"} tabIndex={0} className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full min-w-[680px] text-left text-sm">
        <caption className="sr-only">{label}. Балл недели и GPA — предпросмотр по трём заполненным значениям.</caption>
        <thead className="bg-surface-muted text-muted"><tr>
          <th scope="col" className="p-3 font-medium">Неделя</th>
          {weeklyCategories.map((category) => <th key={category} scope="col" className="p-3 font-medium">{labels[category]}</th>)}
          <th scope="col" className="p-3 font-medium">Средний балл</th><th scope="col" className="p-3 font-medium">GPA недели</th>
        </tr></thead>
        <tbody className="divide-y divide-border">{weeks.map((week) => {
          const summary = summaries.find((item) => item.week_number === week.week_number);
          return <tr key={week.week_number}>
            <th scope="row" className="p-3 font-semibold tabular-nums">{week.week_number}</th>
            {weeklyCategories.map((category) => {
              const id = `${idPrefix}-week-${week.week_number}-${category}`;
              return <td key={category} className="p-2">
                <label htmlFor={id} className="sr-only">Неделя {week.week_number}, {labels[category]}</label>
                <Input id={id} name={id} type="number" min={0} max={100} step="any" inputMode="decimal"
                  className="w-24 tabular-nums" value={week[category] ?? ""} disabled={disabled}
                  onChange={(event) => onChange(week.week_number, category, event.target.value === "" ? null : Number(event.target.value))} />
              </td>;
            })}
            <td className="p-3 tabular-nums">{summary?.average?.toFixed(2) ?? "—"}</td>
            <td className="p-3 tabular-nums">{summary?.grade_points?.toFixed(2) ?? "—"}{summary?.grade && <span className="ml-2 text-muted">{summary.grade}</span>}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
  </div>;
}

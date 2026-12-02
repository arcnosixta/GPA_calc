import Link from "next/link";
import { Badge, Card } from "@/components/ui";
import type { RankingPeriod, RankingRow } from "@/lib/data/gamification";

export function PerfectGpaBadge() {
  return <Badge className="border-red-800! bg-red-700! text-white!" title="Точный недельный GPA равен 4.0 при наличии оценённых кредитов">GPA 4.0</Badge>;
}

export function RankingPanels({ gpa, growth, userId, period }: { gpa: RankingRow[]; growth: RankingRow[]; userId: string; period: RankingPeriod }) {
  return <div className="space-y-6">
    <RankingTable id="gpa-ranking" title={"GPA за неделю " + period.week} description="Недельный GPA по полностью заполненным тройкам баллов и сохранённым кредитам предметов." rows={gpa} userId={userId} />
    <RankingTable id="growth-ranking" title={"Рост GPA · неделя " + period.week} description={period.previous_week === null
      ? "У первой недели нет предыдущей недели для сравнения."
      : `Положительный рост от недели ${period.previous_week} к неделе ${period.week} по общим полностью заполненным предметам.`} rows={growth} userId={userId} growth />
  </div>;
}

function RankingTable({ id, title, description, rows, userId, growth = false }: {
  id: string; title: string; description: string; rows: RankingRow[]; userId: string; growth?: boolean;
}) {
  return <Card className="min-w-0 space-y-4">
    <div><h3 id={id} className="text-lg font-semibold">{title}</h3><p className="mt-2 text-sm leading-6 text-muted">{description}</p></div>
    {rows.length === 0 ? <p className="rounded-lg border border-dashed border-border p-5 text-sm leading-6 text-muted">
      {growth ? "Пока нет участников с положительным ростом по общим предметам. Нулевое или отрицательное изменение видно в личной сводке." : "За выбранную неделю пока нет участников с заполненными баллами, которые согласились показать свой недельный GPA."}
    </p> : <div role="region" aria-labelledby={id} tabIndex={0} className="overflow-x-auto rounded-lg border border-border">
      <table className="w-full min-w-[520px] text-left text-sm">
        <caption className="sr-only">{title}</caption>
        <thead className="bg-surface-muted text-muted"><tr>
          <th scope="col" className="p-4 font-medium">Место</th><th scope="col" className="p-4 font-medium">Участник</th>
          <th scope="col" className="p-4 text-right font-medium">{growth ? "Рост GPA" : "Недельный GPA"}</th>
        </tr></thead>
        <tbody className="divide-y divide-border">{rows.map((row) => <tr key={row.user_id} className={row.user_id === userId ? "bg-surface-muted" : ""}>
          <td className="p-4 align-top font-semibold tabular-nums">{row.rank}</td>
          <th scope="row" className="max-w-sm p-4 align-top font-normal">
            <div className="flex flex-wrap items-center gap-2"><Link href={`/students/${row.user_id}`} className="break-words font-semibold underline decoration-border underline-offset-4 hover:decoration-foreground">{row.display_name}</Link>{row.user_id === userId && <Badge>Вы</Badge>}{row.perfect_gpa && <PerfectGpaBadge />}</div>
            <p className="mt-2 break-words text-xs leading-5 text-muted">{[row.group_name, row.university_name].filter(Boolean).join(" · ") || "Группа не указана"}</p>
          </th>
          <td className="whitespace-nowrap p-4 text-right align-top">
            <p className="font-semibold tabular-nums">{growth && row.growth !== null ? `+${row.growth.toFixed(2)}` : row.gpa.toFixed(2)}</p>
            <p className="mt-2 text-xs text-muted">{growth ? `GPA ${row.baseline_gpa?.toFixed(2) ?? "—"} → ${row.comparison_gpa?.toFixed(2) ?? "—"}` : `${row.graded_subjects} предм. · ${row.graded_credits} кредитов`}</p>
            {growth && <p className="mt-1 text-xs text-muted">Общих предметов — {row.compared_subjects} · {row.comparison_credits} кредитов</p>}
          </td>
        </tr>)}</tbody>
      </table>
    </div>}
    <p className="text-xs leading-5 text-muted">{growth ? "Сравнение использует одинаковый набор предметов двух недель и может отличаться от полного недельного GPA. При равном росте выше GPA сравнения, затем количество сравниваемых кредитов." : "При равном недельном GPA выше участник с большим количеством оценённых кредитов."} Баллы вводят сами участники.</p>
  </Card>;
}

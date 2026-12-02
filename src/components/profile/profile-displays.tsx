import { getCosmeticAsset } from "@/lib/cosmetics";
import type { PublicProfile } from "@/lib/data/profile-cosmetics";

type Item = { id: string; asset_key: string; title: string };
export function ProfileDisplays({ ids, items, charts }: { ids: string[]; items: Item[]; charts: PublicProfile["charts"] | undefined }) {
  return <div className="grid min-w-0 gap-5 lg:grid-cols-2">{ids.map((id) => {
    const item = items.find((candidate) => candidate.id === id), asset = item && getCosmeticAsset(item.asset_key);
    if (!item || !asset || (asset.kind !== "profile_board" && asset.kind !== "profile_chart")) return null;
    const weeks = charts?.weeks ?? [], last = weeks.at(-1);
    return <section key={id} aria-label={item.title} className={"min-w-0 space-y-4 p-5 " + (asset.boardClassName ?? "rounded-xl border border-border bg-surface")}>
      <h2 className="font-semibold">{item.title}</h2>
      <p className="text-xs opacity-70">{charts?.academic_year ?? "Текущий учебный период"} · {charts?.term === 2 ? "весна" : "осень"}. Только заполненные недели.</p>
      {!last ? <p className="text-sm opacity-75">Данные появятся после заполнения недельных баллов.</p> : asset.chart === "line" || asset.chart === "bars" ? <>
        <div className="overflow-x-auto" role="region" aria-label={item.title + ": график GPA"} tabIndex={0}>
          <svg viewBox="0 0 420 140" className="h-40 w-full min-w-72" role="img" aria-label="Фактический GPA по неделям от 0 до 4">
            {[0, 2, 4].map((gpa) => <g key={gpa}><line x1="25" x2="410" y1={120-gpa*25} y2={120-gpa*25} stroke="currentColor" opacity=".15" /><text x="2" y={124-gpa*25} fontSize="10" fill="currentColor">{gpa}</text></g>)}
            {weeks.map((point, index) => {
              const x = 30 + (point.week-1)*24, y=120-point.gpa*25, prior=weeks[index-1];
              return <g key={point.week}>{asset.chart === "bars" ? <rect x={x-5} y={y} width="10" height={120-y} fill="currentColor" /> : <>
                {prior && prior.week === point.week-1 && <line x1={30+(prior.week-1)*24} y1={120-prior.gpa*25} x2={x} y2={y} stroke="currentColor" strokeWidth="2" />}
                <circle cx={x} cy={y} r="3" fill="currentColor" /></>}
                <title>Неделя {point.week}: GPA {point.gpa.toFixed(2)}, кредитов {point.credits}</title><text x={x} y="136" textAnchor="middle" fontSize="8" fill="currentColor">{point.week}</text></g>;
            })}
          </svg>
        </div>
        <details className="text-sm"><summary className="cursor-pointer">Показать значения таблицей</summary><table className="mt-3 w-full text-left"><thead><tr><th>Неделя</th><th>GPA</th><th>Кредиты</th></tr></thead><tbody>{weeks.map((point)=><tr key={point.week}><td>{point.week}</td><td>{point.gpa.toFixed(2)}</td><td>{point.credits}</td></tr>)}</tbody></table></details>
      </> : <dl className="grid grid-cols-2 gap-4"><div><dt className="text-sm opacity-70">Неделя {last.week}</dt><dd className="mt-2 text-3xl font-semibold">{last.gpa.toFixed(2)} GPA</dd></div><div><dt className="text-sm opacity-70">Оценено кредитов</dt><dd className="mt-2 text-3xl font-semibold">{last.credits}</dd></div></dl>}
    </section>;
  })}</div>;
}

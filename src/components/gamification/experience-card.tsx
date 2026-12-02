"use client";

import { useEffect, useId, useState } from "react";
import { Button, Card } from "@/components/ui";
import { readExperienceSummary, type ExperienceSummary } from "@/lib/data/experience";
import { dataErrorMessage, SessionExpiredError } from "@/lib/data/errors";

type ReadState = { status: "loading" } | { status: "error"; message: string } |
  { status: "ready"; summary: ExperienceSummary };

const gpaFormat = new Intl.NumberFormat("ru-RU");
const awardedDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium" });

function experienceError(cause: unknown) {
  if (cause instanceof SessionExpiredError || (cause && typeof cause === "object" &&
    "code" in cause && cause.code === "PGRST301")) return dataErrorMessage(cause);
  return "Не удалось загрузить опыт. Повторите попытку.";
}

export function ExperienceCard({ userId, revision = 0 }: { userId: string; revision?: number }) {
  const heading = useId();
  const [state, setState] = useState<ReadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let request: AbortController | undefined;
    let scheduled: ReturnType<typeof setTimeout>;

    async function load() {
      request?.abort();
      const current = new AbortController();
      request = current;
      setState({ status: "loading" });
      const timeout = AbortSignal.timeout(15_000);
      try {
        const summary = await readExperienceSummary(userId, AbortSignal.any([current.signal, timeout]));
        if (!current.signal.aborted && !timeout.aborted) setState({ status: "ready", summary });
        else if (!current.signal.aborted) setState({ status: "error", message: experienceError(null) });
      } catch (cause) {
        if (!current.signal.aborted) setState({ status: "error", message: experienceError(cause) });
      }
    }

    function refresh() {
      if (document.visibilityState === "hidden") return;
      clearTimeout(scheduled);
      scheduled = setTimeout(() => { void load(); }, 0);
    }

    scheduled = setTimeout(() => { void load(); }, 0);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(scheduled);
      request?.abort();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [attempt, revision, userId]);

  return <section aria-labelledby={heading}>
    <Card className="min-w-0 space-y-4">
      <h2 id={heading} className="text-xl font-semibold">Учебный опыт</h2>
      {state.status === "loading" && <p role="status" className="text-sm text-muted">Загружаем опыт…</p>}
      {state.status === "error" && <div className="space-y-3">
        <p role="alert" className="text-sm">{state.message}</p>
        <Button variant="secondary" onClick={() => setAttempt((value) => value + 1)}>Обновить опыт</Button>
      </div>}
      {state.status === "ready" && <ExperienceDetails summary={state.summary} />}
    </Card>
  </section>;
}

function ExperienceDetails({ summary }: { summary: ExperienceSummary }) {
  const next = summary.milestones.find(({ awarded_at }) => awarded_at === null);
  return <>
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
      <div className="col-span-2 sm:col-span-1">
        <dt className="text-sm text-muted">Всего</dt>
        <dd className="text-2xl font-semibold tabular-nums">{summary.total_xp} XP</dd>
      </div>
      <div><dt className="text-sm text-muted">За дуэли</dt><dd className="font-semibold tabular-nums">{summary.quiz_xp} XP</dd></div>
      <div><dt className="text-sm text-muted">За GPA</dt><dd className="font-semibold tabular-nums">{summary.gpa_xp} XP</dd></div>
    </dl>
    <div className="space-y-2 border-t border-border pt-4">
      {next ? <>
        <p className="text-sm font-semibold">Следующая ступень GPA {gpaFormat.format(next.threshold)}</p>
        {summary.current_gpa === null
          ? <p className="text-sm text-muted">Прогресс появится после оценивания первых кредитов.</p>
          : <progress aria-label="Прогресс до следующей ступени GPA" className="h-2 w-full accent-foreground"
            value={summary.current_gpa} max={next.threshold} />}
      </> : <p className="text-sm font-semibold">Все ступени GPA получены</p>}
      <ul aria-label="Ступени GPA" className="grid gap-2 text-sm sm:grid-cols-2">
        {summary.milestones.map(({ milestone_key, threshold, xp, awarded_at }) => (
          <li key={milestone_key} className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 rounded-lg bg-surface-muted p-2">
            <span>GPA {gpaFormat.format(threshold)} · {xp} XP</span>
            <span className="text-muted">{awarded_at
              ? <time dateTime={awarded_at}>{awardedDate.format(new Date(awarded_at))}</time>
              : "Ожидается"}</span>
          </li>
        ))}
      </ul>
    </div>
  </>;
}

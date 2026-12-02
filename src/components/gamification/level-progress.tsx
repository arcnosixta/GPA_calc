"use client";

import { useEffect, useState } from "react";
import { Button, Card } from "@/components/ui";
import { readExperienceSummary } from "@/lib/data/experience";
import { calculateLevel } from "@/lib/experience-level";

export function LevelProgress({ userId, totalXp, revision = 0 }: {
  userId?: string; totalXp?: number; revision?: number;
}) {
  const [loaded, setLoaded] = useState<{ userId: string; xp: number } | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (totalXp !== undefined || !userId) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      setError(false);
      try {
        const summary = await readExperienceSummary(userId, abort.signal);
        if (!abort.signal.aborted) setLoaded({ userId, xp: summary.total_xp });
      } catch { if (!abort.signal.aborted) setError(true); }
    }, 0);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [userId, totalXp, revision, retry]);
  const xp = totalXp ?? (loaded?.userId === userId ? loaded?.xp : undefined);
  if (xp === undefined) return <Card>
    {error ? <div className="flex flex-wrap items-center gap-3"><p role="alert">Не удалось загрузить уровень.</p>
      <Button variant="secondary" onClick={() => setRetry((value) => value + 1)}>Повторить</Button></div>
      : <p role="status" className="text-sm text-muted">Загружаем уровень…</p>}
  </Card>;
  const level = calculateLevel(xp);
  return <Card className="min-w-0 space-y-3">
    <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-3">
      <div className="shrink-0"><p className="text-xs text-muted">Уровень студента</p><p className="text-3xl font-semibold tabular-nums">{level.level}</p></div>
      <div className="min-w-0 flex-1 basis-48 space-y-2">
        <div className="flex flex-wrap justify-between gap-2 text-sm"><span>{level.earnedInLevel} / {level.requiredForNextLevel} XP</span><span className="text-muted">До уровня {level.level + 1}</span></div>
        <progress aria-label={`Опыт до уровня ${level.level + 1}`} value={level.earnedInLevel} max={level.requiredForNextLevel} className="h-3 w-full accent-foreground" />
      </div>
    </div>
    {error && <p role="status" className="text-xs text-muted">Показан последний загруженный уровень. Обновить его можно после переподключения.</p>}
  </Card>;
}

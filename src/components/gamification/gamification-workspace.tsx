"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Badge, Button, Card, PageHeader, buttonStyles } from "@/components/ui";
import { readGamificationHome, setRankingParticipation, type GamificationHome } from "@/lib/data/gamification";
import { dataErrorMessage } from "@/lib/data/errors";
import { PerfectGpaBadge, RankingPanels } from "./ranking-panels";
import { ExperienceCard } from "./experience-card";
import { QuizPanel } from "./quiz-panel";
import { ShopPanel } from "./shop-panel";

const tabs = [{ id: "rankings", label: "Рейтинги" }, { id: "quiz", label: "Онлайн-дуэль" }, { id: "shop", label: "Магазин" }] as const;

export function GamificationWorkspace() {
  const [home, setHome] = useState<GamificationHome | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const mutation = useRef<AbortController | null>(null);
  const requestedTab = useSearchParams().get("tab");
  const tab = tabs.find((item) => item.id === requestedTab)?.id ?? "rankings";
  const [walletRevision, setWalletRevision] = useState(0);
  const [experienceRevision, setExperienceRevision] = useState(0);
  const refreshExperience = useCallback(() => setExperienceRevision((value) => value + 1), []);
  const walletChanged = useCallback(() => setWalletRevision((value) => value + 1), []);

  function selectTab(id: typeof tabs[number]["id"]) {
    if (id === tab) return;
    const url = new URL(window.location.href);
    url.searchParams.set("tab", id);
    window.history.replaceState(null, "", url);
  }

  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next = index;
    if (event.key === "ArrowRight") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (index + tabs.length - 1) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    selectTab(tabs[next].id);
    document.getElementById(`gamification-tab-${tabs[next].id}`)?.focus();
  }

  useEffect(() => {
    const abort = new AbortController();
    let active = true;
    async function load() {
      setLoading(true);
      try {
        const result = await readGamificationHome(abort.signal);
        if (active) { setHome(result); setError(""); }
      } catch (cause) { if (active) setError(dataErrorMessage(cause)); }
      finally { if (active) setLoading(false); }
    }
    void load();
    return () => { active = false; abort.abort(); mutation.current?.abort(); };
  }, [revision]);

  async function changeParticipation() {
    if (!home || mutation.current || loading) return;
    const abort = new AbortController();
    mutation.current = abort;
    setSaving(true);
    try {
      const result = await setRankingParticipation(!home.me.ranking_enabled, abort.signal);
      if (!abort.signal.aborted) { setHome(result); setError(""); }
    } catch (cause) { if (!abort.signal.aborted) setError(dataErrorMessage(cause)); }
    finally { mutation.current = null; if (!abort.signal.aborted) setSaving(false); }
  }

  return <div className="min-w-0 space-y-8">
    <PageHeader eyebrow="Учебное сообщество" title="Геймификация" description="Ваш учебный результат, рост GPA и дуэли с другими участниками."
      action={<Link href="/dashboard" className={buttonStyles("secondary")}>На главную</Link>} />
    {home && <ExperienceCard key={home.me.user_id} userId={home.me.user_id} revision={walletRevision + experienceRevision} />}
    <div role="tablist" aria-label="Разделы геймификации" className="flex flex-wrap gap-3">
      {tabs.map((item, index) => <Button key={item.id} role="tab" id={`gamification-tab-${item.id}`}
        aria-controls={`gamification-panel-${item.id}`} aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1}
        variant={tab === item.id ? "primary" : "secondary"} onClick={() => selectTab(item.id)} onKeyDown={(event) => moveTab(event, index)}>
        {item.label}
      </Button>)}
    </div>
    <p className="text-xs leading-5 text-muted">Переключение вкладки не ставит дуэль на паузу. Если игра началась, вернитесь во вкладку «Онлайн-дуэль», чтобы отвечать на вопросы.</p>
    {error && <div className="space-y-3 rounded-xl border border-border p-4">
      <p role="alert" className="text-sm leading-6">{error}</p>
      <Button variant="secondary" disabled={loading || saving} onClick={() => setRevision((value) => value + 1)}>Обновить данные</Button>
    </div>}
    {loading && <p role="status" className="text-sm text-muted">Загружаем результаты…</p>}
    {home && <>
      <div id="gamification-panel-rankings" role="tabpanel" aria-labelledby="gamification-tab-rankings" hidden={tab !== "rankings"} tabIndex={0}>
      <section id="rankings" aria-labelledby="rankings-title" className="scroll-mt-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3"><h2 id="rankings-title" className="text-2xl font-semibold tracking-tight">Учебные рейтинги</h2>
          <Button variant="ghost" disabled={loading || saving} onClick={() => setRevision((value) => value + 1)}>Обновить</Button>
        </div>
        <Card className="space-y-5">
          <div className="grid gap-6 sm:grid-cols-2">
            <div><p className="text-sm text-muted">Мой общий GPA</p><div className="mt-3 flex flex-wrap items-center gap-3"><p className="text-4xl font-semibold tabular-nums">{home.me.gpa?.toFixed(2) ?? "—"}</p>{home.me.perfect_gpa && <PerfectGpaBadge />}</div>
              <p className="mt-3 text-xs leading-5 text-muted">Оценённых кредитов — {home.me.graded_credits}. Достижение GPA 4.0 зависит от точного значения.</p></div>
            <div><p className="text-sm text-muted">Изменение за {home.period_days} дней</p><p className="mt-3 text-4xl font-semibold tabular-nums">{home.me.growth === null ? "—" : `${home.me.growth > 0 ? "+" : ""}${home.me.growth.toFixed(2)}`}</p>
              <p className="mt-3 text-xs leading-5 text-muted">{home.me.growth === null ? "Для оценки роста нужны два наблюдения. Прошлые значения не восстанавливаются." : `Начальный GPA — ${home.me.baseline_gpa?.toFixed(2) ?? "—"}.`}
                {home.me.history_started_at && ` История ведётся с ${new Date(home.me.history_started_at).toLocaleDateString("ru-RU")}.`}</p></div>
          </div>
          <p className="border-t border-border pt-4 text-sm leading-6 text-muted">GPA рассчитан по вашим сохранённым итоговым оценкам и кредитам. Прогнозы не участвуют. Оценки вводят пользователи, связь с официальными ведомостями пока не подключена.</p>
        </Card>
        <Card className="space-y-4">
          <div className="flex flex-wrap items-center gap-3"><h3 className="text-lg font-semibold">Участие в рейтингах</h3><Badge variant="outline">{home.me.ranking_enabled ? "Вы участвуете" : "По вашему согласию"}</Badge></div>
          <p id="ranking-consent" className="max-w-3xl text-sm leading-6 text-muted">При согласии другие вошедшие участники увидят ваше имя, группу, университет, общий GPA и его рост. Участие можно отключить в любой момент. Email и оценки отдельных предметов остаются закрытыми.</p>
          <Button variant={home.me.ranking_enabled ? "secondary" : "primary"} disabled={saving || loading} aria-describedby="ranking-consent" onClick={() => { void changeParticipation(); }}>
            {saving ? "Сохраняем…" : home.me.ranking_enabled ? "Убрать меня из рейтингов" : "Согласиться и участвовать"}
          </Button>
        </Card>
        <RankingPanels gpa={home.rankings.gpa} growth={home.rankings.growth} userId={home.me.user_id} />
      </section>
      </div>
      {/* Скрытые панели остаются в React: дуэль продолжает отправлять heartbeat. */}
      <div id="gamification-panel-quiz" role="tabpanel" aria-labelledby="gamification-tab-quiz" hidden={tab !== "quiz"} tabIndex={0}>
        <QuizPanel key={home.me.user_id} userId={home.me.user_id} onWalletChange={walletChanged} onWalletReady={refreshExperience} />
      </div>
      <div id="gamification-panel-shop" role="tabpanel" aria-labelledby="gamification-tab-shop" hidden={tab !== "shop"} tabIndex={0}>
        <ShopPanel key={home.me.user_id} userId={home.me.user_id} active={tab === "shop"} walletRevision={walletRevision} onPurchaseConfirmed={refreshExperience} />
      </div>
    </>}
  </div>;
}

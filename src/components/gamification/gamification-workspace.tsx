"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Badge, Button, Card, Field, PageHeader, Select, buttonStyles } from "@/components/ui";
import { readGamificationHome, setRankingParticipation, type GamificationHome, type RankingPeriodInput } from "@/lib/data/gamification";
import { dataErrorMessage, SessionExpiredError } from "@/lib/data/errors";
import { readAccount } from "@/lib/data/profile";
import { PerfectGpaBadge, RankingPanels } from "./ranking-panels";
import { LevelProgress } from "./level-progress";
import { readAcademicYears, type AcademicYear } from "@/lib/data/academic-years";
import { QuizPanel } from "./quiz-panel";
import { ShopPanel } from "./shop-panel";

const tabs = [{ id: "rankings", label: "Рейтинги" }, { id: "quiz", label: "Онлайн-дуэль" }, { id: "shop", label: "Магазин" }] as const;

export function GamificationWorkspace() {
  const [home, setHome] = useState<GamificationHome | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [request, setRequest] = useState<{ period?: RankingPeriodInput; revision: number }>({ revision: 0 });
  const [year, setYear] = useState("");
  const [years, setYears] = useState<AcademicYear[]>([]);
  const [yearError, setYearError] = useState("");
  const [term, setTerm] = useState<1 | 2>(1);
  const [week, setWeek] = useState(1);
  const [userId, setUserId] = useState<string | null>(null);
  const [accountError, setAccountError] = useState("");
  const [accountRevision, setAccountRevision] = useState(0);
  const mutation = useRef<AbortController | null>(null);
  const reading = useRef<AbortController | null>(null);
  const generation = useRef(0);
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

  // The game needs only account identity and stays mounted during ranking reloads/errors.
  useEffect(() => {
    const abort = new AbortController();
    async function loadAccount() {
      try {
        const account = await readAccount(abort.signal);
        if (!account) throw new SessionExpiredError();
        if (!abort.signal.aborted) { setUserId(account.user.id); setAccountError(""); }
      } catch (cause) {
        if (!abort.signal.aborted) { setUserId(null); setAccountError(dataErrorMessage(cause)); }
      }
    }
    void loadAccount();
    return () => abort.abort();
  }, [accountRevision]);

  useEffect(() => {
    const abort = new AbortController();
    void readAcademicYears(abort.signal).then((items) => {
      if (!abort.signal.aborted) { setYears(items); setYearError(""); }
    }).catch(() => { if (!abort.signal.aborted) setYearError("Не удалось загрузить учебные годы."); });
    return () => abort.abort();
  }, [accountRevision]);

  useEffect(() => {
    const abort = new AbortController(), version = ++generation.current;
    reading.current = abort;
    async function load() {
      setLoading(true);
      try {
        const result = await readGamificationHome(abort.signal, request.period);
        if (!abort.signal.aborted && version === generation.current) {
          setHome(result); setError("");
          setYear(result.period.academic_year); setTerm(result.period.term); setWeek(result.period.week);
        }
      } catch (cause) {
        if (!abort.signal.aborted && version === generation.current) { setHome(null); setError(dataErrorMessage(cause)); }
      } finally { if (!abort.signal.aborted && version === generation.current) setLoading(false); }
    }
    void load();
    return () => { abort.abort(); mutation.current?.abort(); };
  }, [request]);

  function reload(period = home?.period ?? request.period) {
    ++generation.current;
    reading.current?.abort(); mutation.current?.abort();
    setHome(null); setError(""); setLoading(true); setSaving(false);
    setRequest((current) => ({ period, revision: current.revision + 1 }));
  }

  function selectPeriod(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!years.some((item) => item.id === year) || !home?.available_weeks.includes(week)) {
      setError("Выберите учебный год и неделю с заполненными баллами.");
      return;
    }
    reload({ academic_year: year, term, week });
  }

  async function changeParticipation() {
    if (!home || mutation.current || loading) return;
    const abort = new AbortController(), version = generation.current;
    mutation.current = abort; setSaving(true);
    try {
      const result = await setRankingParticipation(!home.me.ranking_enabled, abort.signal, home.period);
      if (!abort.signal.aborted && version === generation.current) { setHome(result); setError(""); }
    } catch (cause) { if (!abort.signal.aborted && version === generation.current) setError(dataErrorMessage(cause)); }
    finally {
      if (mutation.current === abort) mutation.current = null;
      if (!abort.signal.aborted && version === generation.current) setSaving(false);
    }
  }

  return <div className="min-w-0 space-y-8">
    <PageHeader eyebrow="Учебное сообщество" title="Геймификация" description="Недельный GPA, рост относительно предыдущей недели и онлайн-дуэли."
      action={<Link href="/dashboard" className={buttonStyles("secondary")}>На главную</Link>} />
    {userId && <LevelProgress key={userId} userId={userId} revision={walletRevision + experienceRevision} />}
    <div role="tablist" aria-label="Разделы геймификации" className="flex flex-wrap gap-3">
      {tabs.map((item, index) => <Button key={item.id} role="tab" id={`gamification-tab-${item.id}`}
        aria-controls={`gamification-panel-${item.id}`} aria-selected={tab === item.id} tabIndex={tab === item.id ? 0 : -1}
        variant={tab === item.id ? "primary" : "secondary"} onClick={() => selectTab(item.id)} onKeyDown={(event) => moveTab(event, index)}>
        {item.label}
      </Button>)}
    </div>
    <p className="text-xs leading-5 text-muted">Переключение вкладки не ставит дуэль на паузу. Если игра началась, вернитесь во вкладку «Онлайн-дуэль», чтобы отвечать на вопросы.</p>
    {accountError && <div className="space-y-3 rounded-xl border border-border p-4"><p role="alert">{accountError}</p>
      <Button variant="secondary" onClick={() => setAccountRevision((value) => value + 1)}>Повторить подключение аккаунта</Button></div>}
    <div id="gamification-panel-rankings" role="tabpanel" aria-labelledby="gamification-tab-rankings" hidden={tab !== "rankings"} tabIndex={0}>
    <section id="rankings" aria-labelledby="rankings-title" className="scroll-mt-6 space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3"><h2 id="rankings-title" className="text-2xl font-semibold tracking-tight">Недельные рейтинги</h2>
        <Button variant="ghost" disabled={loading || saving} onClick={() => reload()}>Обновить</Button>
      </div>
      <Card><form className="grid gap-4 sm:grid-cols-3" onSubmit={selectPeriod}>
        <Field htmlFor="ranking-year" label="Учебный год"><Select id="ranking-year" value={year} disabled={saving || !years.length}
          onChange={(event) => { setYear(event.target.value); reload({ academic_year: event.target.value, term }); }}>
          {!years.length && <option value={year}>{year || "Загрузка годов…"}</option>}
          {years.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </Select></Field>
        <Field htmlFor="ranking-term" label="Полугодие"><Select id="ranking-term" value={term} disabled={saving || !year} onChange={(event) => {
          const value = Number(event.target.value) as 1 | 2; setTerm(value); reload({ academic_year: year, term: value });
        }}>
          <option value={1}>Осеннее · нечётные семестры</option><option value={2}>Весеннее · чётные семестры</option>
        </Select></Field>
        <Field htmlFor="ranking-week" label="Неделя"><Select id="ranking-week" value={week} disabled={saving || loading || !home?.available_weeks.length} onChange={(event) => {
          const value = Number(event.target.value); setWeek(value); reload({ academic_year: year, term, week: value });
        }}>
          {Array.from({ length: 15 }, (_, index) => {
            const value = index + 1, available = home?.available_weeks.includes(value);
            return <option key={value} value={value} disabled={!available}>Неделя {value}{available ? "" : " · нет баллов"}</option>;
          })}
        </Select></Field>
        {yearError && <p role="alert" className="text-sm sm:col-span-3">{yearError} <Button variant="ghost" onClick={() => setAccountRevision((value) => value + 1)}>Повторить</Button></p>}
        <p className="text-xs leading-5 text-muted sm:col-span-3">Сначала показывается последняя заполненная вами неделя. Если её нет — последняя опубликованная неделя или неделя 1. Недели без полных троек баллов недоступны. Выбор недели обновляет все показатели ниже.</p>
      </form></Card>
      {error && <div className="space-y-3 rounded-xl border border-border p-4">
        <p role="alert" className="text-sm leading-6">{error}</p>
        <Button variant="secondary" disabled={loading || saving} onClick={() => reload()}>Повторить загрузку рейтинга</Button>
      </div>}
      {loading && <p role="status" className="text-sm text-muted">Загружаем выбранную неделю…</p>}
      {home && <>
        <p className="text-sm font-semibold">{home.period.academic_year} · {home.period.term === 1 ? "осеннее" : "весеннее"} полугодие · неделя {home.period.week}</p>
        <Card className="space-y-5">
          <div className="grid gap-6 sm:grid-cols-2">
            <div><p className="text-sm text-muted">Мой GPA за неделю {home.period.week}</p><div className="mt-3 flex flex-wrap items-center gap-3"><p className="text-4xl font-semibold tabular-nums">{home.me.gpa?.toFixed(2) ?? "—"}</p>{home.me.perfect_gpa && <PerfectGpaBadge />}</div>
              <p className="mt-3 text-xs leading-5 text-muted">Полностью заполненных предметов — {home.me.graded_subjects}, кредитов — {home.me.graded_credits}. Красное достижение выдаётся за точный недельный GPA 4.0.</p></div>
            <div><p className="text-sm text-muted">Рост к {home.period.previous_week === null ? "предыдущей неделе" : "неделе " + home.period.previous_week}</p><p className="mt-3 text-4xl font-semibold tabular-nums">{home.me.growth === null ? "—" : `${home.me.growth > 0 ? "+" : ""}${home.me.growth.toFixed(2)}`}</p>
              <p className="mt-3 text-xs leading-5 text-muted">{home.period.previous_week === null ? "У первой недели нет предыдущей недели для сравнения." : home.me.growth === null ? "Нет общих предметов с тремя заполненными баллами в обеих неделях. Пустые значения не считаются нулём." : `По общим предметам: ${home.me.baseline_gpa?.toFixed(2)} → ${home.me.comparison_gpa?.toFixed(2)} GPA. Предметов — ${home.me.compared_subjects}, кредитов — ${home.me.comparison_credits}.`}</p></div>
          </div>
          <p className="border-t border-border pt-4 text-sm leading-6 text-muted">Недельный балл предмета — среднее лекций, практики и СРСП при заполнении всех трёх значений. Его GPA взвешивается по сохранённым кредитам. РК, сессия, итог семестра и прогнозы не участвуют. Для роста берутся только общие полностью заполненные предметы двух недель, поэтому GPA сравнения может отличаться от GPA всей недели. Баллы вводят сами участники.</p>
        </Card>
        <Card className="space-y-4">
          <div className="flex flex-wrap items-center gap-3"><h3 className="text-lg font-semibold">Участие в недельных рейтингах</h3><Badge variant="outline">{home.me.ranking_enabled ? "Вы участвуете" : "По вашему согласию"}</Badge></div>
          <p id="ranking-consent" className="max-w-3xl text-sm leading-6 text-muted">При согласии другие вошедшие участники смогут открыть ваш профиль и увидеть имя, группу, университет, роль, оформление, уровень, выбранные графики, недельный GPA и его изменение, а также количество участвующих предметов и кредитов. Одно согласие действует на все недельные рейтинги по учебным периодам. Его можно отключить в любой момент. Email и отдельные баллы предметов остаются закрытыми.</p>
          <Button variant={home.me.ranking_enabled ? "secondary" : "primary"} disabled={saving || loading} aria-describedby="ranking-consent" onClick={() => { void changeParticipation(); }}>
            {saving ? "Сохраняем…" : home.me.ranking_enabled ? "Убрать меня из недельных рейтингов" : "Согласиться и участвовать"}
          </Button>
        </Card>
        <RankingPanels gpa={home.rankings.gpa} growth={home.rankings.growth} userId={home.me.user_id} period={home.period} />
      </>}
    </section>
    </div>
    {/* Панели остаются смонтированными: ошибка рейтинга и смена недели не прерывают игру. */}
    <div id="gamification-panel-quiz" role="tabpanel" aria-labelledby="gamification-tab-quiz" hidden={tab !== "quiz"} tabIndex={0}>
      {userId ? <QuizPanel key={userId} userId={userId} onWalletChange={walletChanged} onWalletReady={refreshExperience} />
        : <p role="status">{accountError ? "Подключите аккаунт, чтобы открыть дуэль." : "Проверяем игровой аккаунт…"}</p>}
    </div>
    <div id="gamification-panel-shop" role="tabpanel" aria-labelledby="gamification-tab-shop" hidden={tab !== "shop"} tabIndex={0}>
      {userId ? <ShopPanel key={userId} userId={userId} active={tab === "shop"} walletRevision={walletRevision} onPurchaseConfirmed={refreshExperience} />
        : <p role="status">{accountError ? "Подключите аккаунт, чтобы открыть магазин." : "Проверяем аккаунт магазина…"}</p>}
    </div>
  </div>;
}

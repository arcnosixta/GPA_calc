"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Card, Field, Select, PageHeader } from "@/components/ui";
import { WorkspaceShell } from "@/components/layout/app-shell";
import { SupabaseProfileForm } from "@/components/auth/supabase-profile-form";
import { PersonalProfile } from "@/components/profile/personal-profile";
import { LevelProgress } from "@/components/gamification/level-progress";
import { dataErrorMessage, SessionExpiredError } from "@/lib/data/errors";
import { readAccount, readProfileCatalog, type Account, type ProfileCatalog } from "@/lib/data/profile";
import { readStudyData, type StudyData } from "@/lib/data/student";
import { readAcademicYears, type AcademicYear } from "@/lib/data/academic-years";
import { readWeeklyProgress } from "@/lib/data/weekly-progress";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { resolveWorkspaceView, siteRoutes } from "@/lib/site-routes";
import { SupabaseAssessment } from "./supabase-assessment";
import { LearningOverview } from "./learning-overview";
import { StudyGoalsPage } from "./study-goals-page";
import type { StudyGoalRepository } from "@/lib/data/study-goal-contract";
import { studyGoalRepository } from "@/lib/data/study-goals";

type Loaded = { account: Account; catalog: ProfileCatalog; study: StudyData; years: AcademicYear[]; weekly: Awaited<ReturnType<typeof readWeeklyProgress>> };

function hasCompleteProfile(account: Account) {
  return Boolean(account.profile.first_name.trim() && account.profile.last_name.trim() && account.profile.group_id);
}

export function SupabaseWorkspace({ children, goalRepository = studyGoalRepository }: { children: ReactNode; goalRepository?: StudyGoalRepository }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const router = useRouter();
  const [state, setState] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const generation = useRef(0);
  const surface = useRef<HTMLDivElement>(null);
  const accountIdentity = useRef<string | null>(null);
  const reload = useCallback(async () => {
    const request = ++generation.current;
    setLoading(true); setError(""); setState(null);
    try {
      const account = await readAccount();
      if (request !== generation.current) return;
      if (!account) { router.replace("/login"); return; }
      accountIdentity.current = account.user.id;
      const view = resolveWorkspaceView(pathname, account.role, hasCompleteProfile(account));
      const needsStudy = view === "study" && pathname !== "/profile";
      const [catalog, years, learning] = await Promise.all([
        readProfileCatalog(),
        needsStudy ? readAcademicYears() : Promise.resolve<AcademicYear[]>([]),
        needsStudy ? (async () => {
          const study = await readStudyData();
          const weekly = await readWeeklyProgress(study.results.flatMap((row) => row.id ? [row.id] : []), account.user.id);
          return { study, weekly };
        })() : Promise.resolve({ study: { results: [], forecasts: [], subjects: [], semesters: [], plans: [], groupSync: null } as StudyData, weekly: { books: [], weeks: [] } }),
      ]);
      const confirmed = await readAccount();
      if (!confirmed || confirmed.user.id !== account.user.id) throw new SessionExpiredError();
      if (request === generation.current) setState({ account, catalog, years, ...learning });
    } catch (error) { if (request === generation.current) setError(dataErrorMessage(error)); }
    finally {
      if (request === generation.current) {
        setLoading(false);
        if (surface.current) surface.current.hidden = false;
      }
    }
  }, [router, pathname]);
  useEffect(() => {
    let active = true;
    const initial = setTimeout(() => { if (active) void reload(); }, 0);
    let subscription: { unsubscribe: () => void } | undefined;
    try {
      subscription = createBrowserSupabaseClient().auth.onAuthStateChange((event, session) => {
        // Defer SDK requests until the auth callback has released its lock.
        const identityChanged = session?.user.id !== accountIdentity.current;
        if (event === "SIGNED_OUT" || (event === "SIGNED_IN" && identityChanged) || event === "USER_UPDATED") {
          generation.current++; setState(null); setLoading(true);
          accountIdentity.current = session?.user.id ?? null;
          if (surface.current) surface.current.hidden = true;
          setTimeout(() => { if (active) void reload(); }, 0);
        }
      }).data.subscription;
    } catch { /* reload displays missing configuration as a connection error. */ }
    const requests = generation;
    // Clear the browser's frozen page before it can be restored for another account.
    const pageHide = () => {
      requests.current++; setState(null); setLoading(true);
      if (surface.current) surface.current.hidden = true;
    };
    const pageShow = (event: PageTransitionEvent) => { if (event.persisted && active) void reload(); };
    window.addEventListener("pagehide", pageHide);
    window.addEventListener("pageshow", pageShow);
    return () => {
      active = false; clearTimeout(initial); requests.current++; subscription?.unsubscribe();
      window.removeEventListener("pagehide", pageHide); window.removeEventListener("pageshow", pageShow);
    };
  }, [reload]);

  const refreshStudy = async () => {
    const account = await readAccount();
    if (!account || account.user.id !== state?.account.user.id) { await reload(); throw new Error("Account changed"); }
    const study = await readStudyData();
    const weekly = await readWeeklyProgress(study.results.flatMap((row) => row.id ? [row.id] : []), account.user.id);
    setState((current) => current && current.account.user.id === account.user.id ? { ...current, study, weekly } : current);
  };
  const dateParts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Almaty", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const today = ["year", "month", "day"].map((type) => dateParts.find((part) => part.type === type)?.value).join("-");
  const requestedYear = search.get("year");
  const year = state?.years.find((item) => item.id === requestedYear)?.id ?? state?.years.find((item) => item.starts_on <= today && item.ends_on >= today)?.id ?? state?.years[0]?.id ?? "";

  const view = state ? resolveWorkspaceView(pathname, state.account.role, hasCompleteProfile(state.account)) : null;
  const content = loading ? <p role="status">Восстанавливаем сеанс и загружаем данные…</p> : error ?
    <Card className="space-y-4"><p role="alert">{error}</p><Button onClick={() => void reload()}>Повторить подключение</Button><Link href="/login" className="ml-4 underline">Войти снова</Link></Card> : !state ?
    <p role="status">Открываем страницу входа…</p> : view === "forbidden" ? <>
      <PageHeader title="Раздел недоступен для этой роли" description="Доступ определяется ролью вашего аккаунта." />
      <Link href="/management/history" className="underline">Открыть свой архив успеваемости</Link>
    </> : view === "page" ? children : view === "onboarding" ?
    <section role="dialog" aria-modal="false" aria-labelledby="complete-profile" className="mx-auto max-w-lg">
      <h1 id="complete-profile" className="mb-4 text-2xl font-semibold">Заполните профиль</h1>
      <Card><SupabaseProfileForm account={state.account} catalog={state.catalog} onSaved={() => void reload()} /></Card>
    </section> : <>
      <PageHeader title={pathname.startsWith("/subjects/") ? "Результаты предмета" : Object.values(siteRoutes).find((route) => route.path === pathname)?.title ?? "Учебное пространство"} description={`${state.account.profile.first_name} ${state.account.profile.last_name}`} />
      {pathname !== "/profile" && !pathname.startsWith("/subjects/") && <YearSelector year={year} years={state.years} onChange={(value) => router.replace(`${pathname}?year=${value}`)} />}
      <WorkspaceContent key={`${state.account.user.id}:${pathname}:${year}`} pathname={pathname} year={year} state={state} onSaved={refreshStudy} onProfile={() => void reload()} goalRepository={goalRepository} initialSemester={Number(search.get("semester")) || undefined} />
    </>;

  const group = state?.catalog.groups.find((item) => item.id === state.account.profile.group_id);
  return <div ref={surface}>{!state ? <main id="main-content" className="mx-auto max-w-lg space-y-6 p-6">{content}</main> : <WorkspaceShell role={state.account.role} mode="supabase" groupName={group?.name}
    profile={{ firstName: state.account.profile.first_name, lastName: state.account.profile.last_name }}>
    <div className="min-w-0 space-y-6">{content}</div>
  </WorkspaceShell>}</div>;
}

function YearSelector({ year, years, onChange }: { year: string; years: AcademicYear[]; onChange: (year: string) => void }) {
  return <div className="max-w-sm"><Field htmlFor="academic-year" label="Учебный год"><Select id="academic-year" value={year} disabled={!years.length} onChange={(event) => onChange(event.target.value)}>
    {!years.length && <option value="">Учебные годы не опубликованы</option>}{years.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
  </Select></Field></div>;
}

function WorkspaceContent({ pathname, year, state, onSaved, onProfile, goalRepository, initialSemester }: { pathname: string; year: string; state: Loaded; onSaved: () => Promise<void>; onProfile: (profile: Account["profile"]) => void; goalRepository?: StudyGoalRepository; initialSemester?: number }) {
  const { account, catalog, study, weekly } = state;
  const rows = study.results.filter((item) => item.academic_year === year);
  if (pathname === "/profile") return <PersonalProfile account={account} catalog={catalog} onProfileSaved={onProfile}
    experience={<LevelProgress key={account.user.id} userId={account.user.id} />} />;
  if (pathname.startsWith("/subjects/")) {
    const result = study.results.find((item) => item.id === pathname.split("/").pop());
    if (!result) return <Card><p>Предмет не найден в вашем личном плане.</p><Link href="/subjects" className="underline">Вернуться к предметам</Link></Card>;
    return <><Card><h2 className="text-xl font-semibold break-words">{result.title}</h2><p>{result.academic_year} · семестр {result.semester} · {result.credits} кр.</p></Card><SupabaseAssessment result={result} onSaved={onSaved} userId={account.user.id} goalRepository={goalRepository} /></>;
  }
  if (!["/dashboard", "/subjects", "/progress", "/progress/simulator", "/progress/goals"].includes(pathname)) return <Card><p>Этот раздел ещё не подключён к личному аккаунту.</p><Link href="/dashboard" className="underline">Вернуться на главную</Link></Card>;
  const subjects = rows.flatMap((item) => item.id && item.semester !== null ? [{ id:item.id, title:item.title ?? "Предмет", semester:item.semester, credits:item.credits ?? 0, grade:item.grade }] : []);
  const goalDataError = rows.some((item) => !item.id || item.semester === null || item.credits === null || item.credits <= 0) ? "Не у всех личных предметов указаны семестр и сохранённые кредиты. Исправьте данные плана; неполные предметы нельзя исключать из цели." : undefined;
  const yearLabel = state.years.find((item) => item.id === year)?.label ?? year;
  if (pathname === "/progress/goals") return <StudyGoalsPage userId={account.user.id} year={year} yearLabel={yearLabel} subjects={subjects} books={weekly.books} weeks={weekly.weeks} initialSemester={initialSemester} repository={goalRepository} dataError={goalDataError} />;
  return <LearningOverview subjects={subjects} books={weekly.books} weeks={weekly.weeks} year={year} pathname={pathname} userId={account.user.id} goalRepository={goalRepository} yearLabel={yearLabel} initialSemester={initialSemester} goalDataError={goalDataError} />;
}

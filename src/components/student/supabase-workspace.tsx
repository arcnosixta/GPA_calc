"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Card, Field, Input, PageHeader } from "@/components/ui";
import { WorkspaceShell } from "@/components/layout/app-shell";
import { SupabaseProfileForm } from "@/components/auth/supabase-profile-form";
import { PersonalProfile } from "@/components/profile/personal-profile";
import { ExperienceCard } from "@/components/gamification/experience-card";
import { dataErrorMessage } from "@/lib/data/errors";
import { readAccount, readProfileCatalog, type Account, type ProfileCatalog } from "@/lib/data/profile";
import { readStudyData, validateYear, type StudyData, type StudentResult } from "@/lib/data/student";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { resolveWorkspaceView, siteRoutes } from "@/lib/site-routes";
import { calculateGpa, earnsCredits } from "./integration-adapter";
import { SupabaseAssessment } from "./supabase-assessment";
import { SupabasePlanSetup } from "./supabase-plan-setup";
import { SupabaseCalendar } from "./supabase-calendar";
import { SubjectListFilters } from "./subject-list-filters";
import { WeeklyGpaOverview } from "./weekly-gpa-overview";

type Loaded = { account: Account; catalog: ProfileCatalog; study: StudyData };

function hasCompleteProfile(account: Account) {
  return Boolean(account.profile.first_name.trim() && account.profile.last_name.trim() && account.profile.group_id);
}

export function SupabaseWorkspace({ children }: { children: ReactNode }) {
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
      const [catalog, study] = await Promise.all([
        readProfileCatalog(),
        view === "study" && pathname !== "/profile" ? readStudyData() :
          Promise.resolve<StudyData>({ results: [], forecasts: [], subjects: [], semesters: [], plans: [], groupSync: null }),
      ]);
      if (request === generation.current) setState({ account, catalog, study });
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
    setState((current) => current && current.account.user.id === account.user.id ? { ...current, study } : current);
  };
  const today = new Date();
  const start = today.getMonth() >= 7 ? today.getFullYear() : today.getFullYear() - 1;
  const requestedYear = search.get("year");
  const year = requestedYear && /^\d{4}-\d{4}$/.test(requestedYear) && Number(requestedYear.slice(5)) === Number(requestedYear.slice(0, 4)) + 1 ? requestedYear : `${start}-${start + 1}`;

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
      {pathname !== "/profile" && <YearSelector key={year} year={year} onChange={(value) => router.replace(`${pathname}?year=${value}`)} />}
      <WorkspaceContent key={`${state.account.user.id}:${pathname}:${year}`} pathname={pathname} year={year} state={state} onSaved={refreshStudy} onProfile={() => void reload()} />
    </>;

  const group = state?.catalog.groups.find((item) => item.id === state.account.profile.group_id);
  return <div ref={surface}>{!state ? <main id="main-content" className="mx-auto max-w-lg space-y-6 p-6">{content}</main> : <WorkspaceShell role={state.account.role} mode="supabase" groupName={group?.name}
    profile={{ firstName: state.account.profile.first_name, lastName: state.account.profile.last_name }}>
    <div className="min-w-0 space-y-6">{content}</div>
  </WorkspaceShell>}</div>;
}

function YearSelector({ year, onChange }: { year: string; onChange: (year: string) => void }) {
  const [error, setError] = useState("");
  return <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get("year"));
    try { validateYear(value); setError(""); onChange(value); } catch (error) { setError(dataErrorMessage(error)); }
  }}><Field htmlFor="academic-year" label="Учебный год"><Input id="academic-year" name="year" defaultValue={year} required pattern="[0-9]{4}-[0-9]{4}" /></Field><Button type="submit" variant="secondary">Показать</Button>{error && <p role="alert">{error}</p>}</form>;
}

function WorkspaceContent({ pathname, year, state, onSaved, onProfile }: { pathname: string; year: string; state: Loaded; onSaved: () => Promise<void>; onProfile: (profile: Account["profile"]) => void }) {
  const { account, catalog, study } = state;
  const group = catalog.groups.find((item) => item.id === account.profile.group_id);
  const universityId = catalog.programs.find((item) => item.id === group?.program_id)?.university_id;
  const rows = study.results.filter((item) => item.academic_year === year);
  const subjects = rows.map((item) => ({ credits: item.credits ?? 0, grade: item.grade }));
  const cumulative = calculateGpa(study.results.map((item) => ({ credits: item.credits ?? 0, grade: item.grade })));
  const projected = calculateGpa(rows.map((item) => ({ credits: item.credits ?? 0, grade: study.forecasts.find((forecast) => forecast.student_subject_id === item.id)?.grade ?? item.grade })));
  if (pathname === "/profile") return <PersonalProfile account={account} catalog={catalog} onProfileSaved={onProfile}
    experience={<ExperienceCard key={account.user.id} userId={account.user.id} />} />;
  if (pathname === "/setup") return <SupabasePlanSetup data={study} year={year} groupId={account.profile.group_id!} onSaved={onSaved} />;
  if (pathname.startsWith("/subjects/")) {
    const result = study.results.find((item) => item.id === pathname.split("/").pop());
    if (!result) return <Card><p>Предмет не найден в вашем личном плане.</p><Link href="/subjects" className="underline">Вернуться к предметам</Link></Card>;
    return <><Card><h2 className="text-xl font-semibold break-words">{result.title}</h2><p>{result.academic_year} · семестр {result.semester} · {result.credits} кр.</p></Card><SupabaseAssessment result={result} forecast={study.forecasts.find((item) => item.student_subject_id === result.id)?.grade} onSaved={onSaved} /></>;
  }
  if (!["/dashboard", "/subjects", "/progress", "/progress/simulator", "/progress/goals"].includes(pathname)) return <Card><p>Этот раздел ещё не подключён к личному аккаунту.</p><Link href="/dashboard" className="underline">Вернуться на главную</Link></Card>;
  return <>
    <div className="grid gap-4 sm:grid-cols-3">{[["GPA за год", calculateGpa(subjects)?.toFixed(2) ?? "—"], ["Общий GPA", cumulative?.toFixed(2) ?? "—"], ["Освоено кредитов за год", String(subjects.filter((item) => earnsCredits(item.grade)).reduce((sum, item) => sum + item.credits, 0))]].map(([title, value]) => <Card key={title}><h2 className="text-sm text-muted">{title}</h2><p className="mt-2 text-3xl font-semibold">{value}</p></Card>)}</div>
    <Card className="space-y-3"><h2 className="text-lg font-semibold">Прогноз GPA за год: {projected?.toFixed(2) ?? "—"}</h2><p className="text-sm text-muted">Используются сохранённые предположения, а для остальных предметов — фактические оценки. Прогноз не изменяет результаты. FX и F участвуют в GPA, но не дают освоенных кредитов.</p></Card>
    {pathname.startsWith("/progress") && <Card className="space-y-3"><h2 className="text-lg font-semibold">Прогресс по семестрам</h2>{[...new Set(rows.map((item) => item.semester))].map((semester) => <p key={semester}>Семестр {semester}: GPA {calculateGpa(rows.filter((item) => item.semester === semester).map((item) => ({ credits: item.credits ?? 0, grade: item.grade })))?.toFixed(2) ?? "—"}</p>)}</Card>}
    {pathname === "/progress" && <WeeklyGpaOverview key={`${account.user.id}:${year}`} subjects={rows.filter((item): item is StudentResult & { id: string; semester: number } => Boolean(item.id) && item.semester !== null)} />}
    <Card className="space-y-4">
      <h2 className="text-lg font-semibold">Предметы · {year}</h2>
      {!rows.length ? <p>План пока пуст. Добавьте первый предмет из каталога.</p> : pathname === "/subjects" ? (
        <SubjectListFilters subjects={rows}>{(filtered) => <StudyResultsList rows={filtered} year={year} />}</SubjectListFilters>
      ) : <StudyResultsList rows={rows} year={year} />}
      <Link className="inline-block underline" href={`/setup?year=${year}`}>Добавить предмет</Link>
    </Card>
    {pathname === "/dashboard" && universityId && <SupabaseCalendar key={`${universityId}:${year}`} universityId={universityId} year={year} />}
  </>;
}

function StudyResultsList({ rows, year }: { rows: StudentResult[]; year: string }) {
  return <ul className="divide-y divide-border">{rows.map((item) => (
    <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 py-4">
      <div className="min-w-0">
        <Link className="break-words font-semibold underline underline-offset-4" href={`/subjects/${item.id}?year=${year}`}>{item.title}</Link>
        <p className="mt-1 text-sm text-muted">{item.code ? `${item.code} · ` : ""}Семестр {item.semester} · {item.credits} кр.</p>
      </div>
      <span>{item.grade ?? "Нет оценки"} · {item.final_score ?? "—"}</span>
    </li>
  ))}</ul>;
}

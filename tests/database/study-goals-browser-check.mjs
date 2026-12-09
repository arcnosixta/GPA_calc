// Real application + migrated PGlite SQL/RLS. Only Auth and HTTP transport are
// local fixtures; no cloud account, credential or study record is used.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "playwright";
import { createProfileFixture, sessionCookie, users } from "../profile/browser-fixture.mjs";
import { attachStudyGoalsTransport } from "./study-goals-browser-transport.mjs";

const appPort = 3172, apiPort = 3173;
const fixture = await createProfileFixture({ appPort, apiPort });
const { base, api, query, queryAsUser } = fixture;
const pause = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));
const flags = { failWrite: false, loseResponse: false, delayed: null };
const calls = [];
const runtimeErrors = [];
const subjects = new Map();
const years = ["2026-2027", "2025-2026"];
const weekRows = Array.from({ length: 15 }, (_, index) => ({
  week_number: index + 1, lecture: index === 0 ? 50 : null,
  practice: index === 0 ? 50 : null, srsp: index === 0 ? 50 : null,
}));
let browser, next, context, page, releaseDelayedResponse, output = "";
const contexts = [];

async function ready(target) {
  await target.waitFor({ state: "visible" });
  for (let attempt = 0; attempt < 250; attempt++) { if (await target.isEnabled()) return; await pause(100); }
  assert.fail("Goal input did not finish loading");
}


async function login(user, path = "/progress/goals?year=2026-2027&semester=3") {
  const browserContext = await browser.newContext({ viewport: { width: 360, height: 900 }, reducedMotion: "reduce" });
  contexts.push(browserContext);
  await attachStudyGoalsTransport(browserContext, { api, base, queryAsUser, flags, calls });
  await browserContext.addCookies([sessionCookie(user, base)]);
  const currentPage = await browserContext.newPage();
  currentPage.setDefaultTimeout(25_000);
  currentPage.on("pageerror", (error) => runtimeErrors.push(error.message));
  await currentPage.goto(base + path);
  await ready(currentPage.locator('input[name="target"]').first());
  return { context: browserContext, page: currentPage };
}
const target = (currentPage = page, index = 0) => currentPage.locator('input[name="target"]').nth(index);
const panel = (currentPage = page, index = 0) => target(currentPage, index).locator("xpath=ancestor::form/..");
const saved = (currentPage = page, index = 0) => panel(currentPage, index).getByText("Цель сохранена и перечитана.", { exact: true }).waitFor();

async function save(value, currentPage = page, index = 0) {
  await ready(target(currentPage, index));
  await target(currentPage, index).fill(value);
  await panel(currentPage, index).getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await saved(currentPage, index);
}
async function setScenario(value, currentPage = page, index = 0) {
  const box = panel(currentPage, index);
  const input = box.locator('input[name="weekly"]');
  if (!(await input.isVisible())) await box.getByText("Изменить сценарий будущих недель", { exact: true }).click();
  await input.fill(value);
}
async function overflow(currentPage = page) {
  // The development overlay is not product UI; production runs need no override.
  if (process.env.STUDY_GOALS_BROWSER_MODE !== "production") await currentPage.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
  await currentPage.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.ok(await currentPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "No page overflow");
}
async function snapshotFacts() {
  const result = {};
  for (const table of ["public.student_subjects", "public.weekly_gradebooks", "public.weekly_assessments", "public.assessments", "public.grade_forecasts",
    "public.student_results", "public.gamification_gpa_snapshots", "public.gamification_ranking_preferences", "private.quiz_wallets", "private.quiz_rewards", "private.gpa_xp_rewards"]) {
    result[table] = (await query(`select coalesce(jsonb_agg(to_jsonb(entry) order by to_jsonb(entry)::text),'[]'::jsonb) as value from ${table} entry`)).rows[0].value;
  }
  return result;
}
const subjectGoal = async (id) => (await query("select to_jsonb(entry) as value from public.subject_goals entry where student_subject_id=$1", [id])).rows[0]?.value;
const semesterGoal = async (user, semester = 3, year = years[0]) => (await query("select to_jsonb(entry) as value from public.semester_goals entry where student_id=$1 and academic_year=$2 and semester=$3", [user, year, semester])).rows[0]?.value;

try {
  for (const user of users) {
    await queryAsUser(user, "select public.sync_group_plan()");
    const ids = [];
    for (const [year, semester] of [[years[0], 3], [years[0], 4], [years[1], 3]]) {
      const existing = (await queryAsUser(user, "select id from public.student_subjects where subject_id='math' and academic_year=$1 and semester=$2", [year, semester])).rows[0];
      const row = existing ?? (await queryAsUser(user, "insert into public.student_subjects(subject_id,academic_year,semester) values('math',$1,$2) returning id", [year, semester])).rows[0];
      ids.push(row.id);
      await queryAsUser(user, "select public.weekly_gradebook_save($1,$2::jsonb,null,null,null)", [row.id, JSON.stringify(weekRows)]);
    }
    subjects.set(user, ids);
  }
  await query("update public.student_subjects set title=$1 where id=$2", ["Длинноеназваниепредметадляпроверкипереносастрокивблокецели", subjects.get(users[0])[0]]);
  const factsBefore = await snapshotFacts();
  next = spawn(process.execPath, ["node_modules/next/dist/bin/next", process.env.STUDY_GOALS_BROWSER_MODE === "production" ? "start" : "dev", "--hostname", "127.0.0.1", "--port", String(appPort)], {
    cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NEXT_PUBLIC_DATA_MODE: "supabase", NEXT_PUBLIC_SUPABASE_URL: api, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "local-test-key" },
  });
  next.stdout.on("data", (chunk) => { output += chunk; }); next.stderr.on("data", (chunk) => { output += chunk; });
  for (let attempt = 0; attempt < 120; attempt++) {
    if (next.exitCode !== null) throw new Error(output);
    try { if ((await fetch(base + "/login")).ok) break; } catch { /* starting */ }
    if (attempt === 119) throw new Error(output);
    await pause(500);
  }
  browser = await chromium.launch({ channel: process.env.STUDY_GOAL_BROWSER_CHANNEL ?? "chrome", headless: true });
  const personalId = subjects.get(users[0])[0];
  ({ context, page } = await login(users[0], `/subjects/${personalId}?year=${years[0]}`));
  assert.equal(await page.getByText("Черновик, не сохранён", { exact: false }).count(), 0);
  const forecast = page.getByRole("heading", { name: "Автоматический прогноз итога", exact: true }).locator("..");
  const forecastBefore = await forecast.innerText();
  await panel().getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await panel().getByRole("alert").filter({ hasText: "Введите GPA" }).waitFor();
  assert.ok(await target().evaluate((input) => document.activeElement === input), "Invalid target receives keyboard focus");
  await setScenario("100"); await target().fill("3,40"); await target().press("Enter"); await saved();
  await panel().getByRole("heading", { name: "Цель достижима при указанном сценарии", exact: true }).waitFor();
  assert.equal((await subjectGoal(personalId)).target_gpa, 3.4);
  assert.equal(await forecast.innerText(), forecastBefore);
  assert.ok(calls.filter((call) => call.name === "save_study_goal").every((call) => !("futureWeeklyScore" in call.body)), "Scenario never becomes goal data");
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 900 }); await overflow();
    await mkdir("coverage/study-goals-data", { recursive: true });
    await page.screenshot({ path: `coverage/study-goals-data/subject-${width}.png`, fullPage: true });
  }
  await page.reload(); await ready(target()); assert.equal(await target().inputValue(), "3.4");
  assert.equal(await panel().locator('input[name="weekly"]').inputValue(), "", "Future weekly scenario is not persisted");
  await context.close();
  ({ context, page } = await login(users[0], `/subjects/${personalId}?year=${years[0]}`));
  assert.equal(await target().inputValue(), "3.4", "New session restores the goal");
  await save("3.5");
  assert.equal((await subjectGoal(personalId)).target_gpa, 3.5);

  // Every existing surface reads the same persisted semester goal.
  await page.goto(base + `/dashboard?year=${years[0]}&semester=3`); await ready(target());
  await save("3");
  for (const path of ["/progress", "/progress/goals"]) {
    await page.goto(base + `${path}?year=${years[0]}&semester=3`); await ready(target());
    assert.equal(await target().inputValue(), "3");
    for (const width of [320, 360]) { await page.setViewportSize({ width, height: 900 }); await overflow(); }
  }
  await page.screenshot({ path: "coverage/study-goals-data/goals-360.png", fullPage: true });
  const readStart = calls.length;
  await page.reload(); await ready(target());
  await page.waitForFunction(() => [...document.querySelectorAll('input[name="target"]')].every((input) => !input.disabled));
  assert.ok(calls.slice(readStart).filter((call) => ["subject_goals", "semester_goals"].includes(call.name)).length <= 2, "Panels share one goals load instead of querying each card");
  await page.getByLabel("Семестр", { exact: true }).selectOption("4");
  await panel().getByText(`${years[0]} учебный год · семестр 4`, { exact: true }).waitFor(); await ready(target());
  assert.equal(await target().inputValue(), ""); await save("2.5");
  await page.getByLabel("Семестр", { exact: true }).selectOption("3");
  await panel().getByText(`${years[0]} учебный год · семестр 3`, { exact: true }).waitFor(); await ready(target()); assert.equal(await target().inputValue(), "3");
  await page.getByLabel("Учебный год", { exact: true }).selectOption(years[1]);
  await panel().getByText(`${years[1]} учебный год · семестр 3`, { exact: true }).waitFor(); await ready(target());
  assert.equal(await target().inputValue(), ""); await save("2");
  assert.equal((await semesterGoal(users[0], 3, years[1])).target_gpa, 2);
  assert.equal((await semesterGoal(users[0], 3, years[0])).target_gpa, 3);
  await page.goto(base + `/subjects/${subjects.get(users[0])[1]}?year=${years[0]}`); await ready(target());
  assert.equal(await target().inputValue(), ""); await save("0");
  assert.equal((await subjectGoal(subjects.get(users[0])[1])).target_gpa, 0);

  // Failed response must never display a success notice; retry reloads real SQL.
  flags.failWrite = true;
  await target().fill("2.2"); await panel().getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await panel().getByRole("alert").waitFor();
  assert.equal(await panel().getByText("Цель сохранена и перечитана.", { exact: true }).count(), 0);
  assert.equal((await subjectGoal(subjects.get(users[0])[1])).target_gpa, 0);
  flags.failWrite = false;
  await panel().getByRole("button", { name: "Повторить загрузку цели", exact: true }).click(); await ready(target());
  assert.equal(await target().inputValue(), "0");
  flags.loseResponse = true;
  await target().fill("2.4"); await panel().getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await panel().getByRole("alert").waitFor();
  assert.equal(await panel().getByText("Цель сохранена и перечитана.", { exact: true }).count(), 0);
  await panel().getByRole("button", { name: "Повторить загрузку цели", exact: true }).click(); await ready(target());
  assert.equal(await target().inputValue(), "2.4");

  // Two editors cannot silently overwrite each other's revision.
  const otherEditor = await login(users[0], `/subjects/${subjects.get(users[0])[1]}?year=${years[0]}`);
  await target().fill("2.8");
  await save("2.6", otherEditor.page);
  await panel().getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await panel().getByRole("alert").waitFor();
  assert.equal((await subjectGoal(subjects.get(users[0])[1])).target_gpa, 2.6);
  await panel().getByRole("button", { name: "Повторить загрузку цели", exact: true }).click(); await ready(target());
  assert.equal(await target().inputValue(), "2.6"); await otherEditor.context.close();

  // A commits while its response is delayed; switching account prevents stale UI.
  let markStarted;
  const started = new Promise((done) => { markStarted = done; });
  flags.delayed = { started: markStarted, release: new Promise((done) => { releaseDelayedResponse = done; }) };
  await target().fill("2.7"); await panel().getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await Promise.race([started, pause(25000).then(() => { throw new Error("Delayed SQL operation did not start"); })]);
  await context.clearCookies(); await context.addCookies([sessionCookie(users[1], base)]);
  await page.goto(base + `/subjects/${subjects.get(users[1])[1]}?year=${years[0]}`);
  releaseDelayedResponse(); await ready(target()); await pause(250);
  assert.equal(await target().inputValue(), "");
  assert.equal(await panel().getByText("Цель сохранена и перечитана.", { exact: true }).count(), 0);
  assert.equal((await subjectGoal(subjects.get(users[0])[1])).target_gpa, 2.7);
  await save("1.5");
  assert.equal((await subjectGoal(subjects.get(users[1])[1])).target_gpa, 1.5);

  // Both students and every role restore, edit and delete only their own goals.
  for (const user of [users[1], users[2], users[3]]) {
    let account = await login(user);
    assert.equal(await target(account.page).inputValue(), "");
    await save("3.1", account.page);
    assert.equal((await semesterGoal(user)).target_gpa, 3.1);
    await account.page.reload(); await ready(target(account.page)); assert.equal(await target(account.page).inputValue(), "3.1");
    await account.context.close();
    account = await login(user);
    assert.equal(await target(account.page).inputValue(), "3.1", "New session restores each role's own goal");
    await save("3.2", account.page);
    assert.equal((await semesterGoal(user)).target_gpa, 3.2);
    await panel(account.page).getByRole("button", { name: "Удалить цель", exact: true }).click();
    await panel(account.page).getByText("Цель удалена.", { exact: true }).waitFor();
    assert.equal(await semesterGoal(user), undefined);
    await account.page.reload(); await ready(target(account.page)); assert.equal(await target(account.page).inputValue(), "");
    await account.context.close();
  }
  assert.deepEqual(await snapshotFacts(), factsBefore, "Goals never modify gradebook, snapshots, forecast, ranking consent, coins or XP");

  await context.close();
  ({ context, page } = await login(users[0], `/subjects/${personalId}?year=${years[0]}`));
  await setScenario("100"); await save("3.4");
  const beforeFactsChange = await subjectGoal(personalId);
  const planBefore = await panel().getByText("Итог плана:", { exact: false }).innerText();
  await page.getByLabel("РК1 · отдельный балл", { exact: true }).fill("0");
  assert.equal(await panel().getByText("Итог плана:", { exact: false }).innerText(), planBefore, "Unsaved grade edits do not alter goals");
  await page.getByRole("button", { name: "Сохранить недельную ведомость", exact: true }).click();
  await page.getByText("Недельная ведомость сохранена. Итог и автоматический прогноз обновлены.", { exact: true }).waitFor();
  await panel().getByRole("heading", { name: "Цель недостижима", exact: true }).waitFor();
  assert.deepEqual(await subjectGoal(personalId), beforeFactsChange, "Fact changes recalculate recommendations without modifying the goal");
  await panel().getByRole("button", { name: "Удалить цель", exact: true }).click();
  await panel().getByText("Цель удалена.", { exact: true }).waitFor();
  assert.equal(await subjectGoal(personalId), undefined);
  await page.reload(); await ready(target()); assert.equal(await target().inputValue(), "");
  assert.deepEqual(runtimeErrors, []);
  const summary = { status: "PASS", database: "migrated PGlite with SET ROLE", auth: "local fixture", roles: 3, accounts: 4,
    routes: ["/subjects/[id]", "/dashboard", "/progress", "/progress/goals"], widths: [320, 360], runtimeErrors };
  await writeFile("coverage/study-goals-data/results.json", JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary));
} catch (error) {
  if (page && !page.isClosed()) console.error((await page.locator("body").innerText()).slice(-4500));
  console.error(output.slice(-4000)); throw error;
} finally {
  releaseDelayedResponse?.();
  for (const browserContext of contexts) await browserContext.close().catch(() => {});
  await browser?.close();
  if (next?.pid && next.exitCode === null) {
    try { if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(next.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); else next.kill(); } catch { /* already stopped */ }
  }
  await fixture.close();
}

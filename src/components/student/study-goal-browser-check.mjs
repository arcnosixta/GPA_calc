// Local acceptance only: real pages and SQL fixture, no cloud credentials or writes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, writeFile, unlink, rmdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { chromium } from "playwright";
import { createProfileFixture, sessionCookie, users } from "../../../tests/profile/browser-fixture.mjs";

const fixture = await createProfileFixture({ appPort: 3162, apiPort: 3163 });
const { base, api, query, queryAsUser } = fixture;
const appRoot = resolve("src/app");
const harnessDirectory = resolve(appRoot, "study-goals-ui-check");
assert.ok(harnessDirectory.startsWith(appRoot + sep));
const harnessFile = resolve(harnessDirectory, "page.tsx");
let browser, page, next, created = false, output = "";
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const errors = [];
try {
  // An ephemeral route mounts the real panel with a controlled contract repository.
  await mkdir(harnessDirectory); created = true;
  await writeFile(harnessFile, `"use client";
import { useState } from "react";
import { StudyGoalPanel } from "@/components/student/study-goal-panel";
import type { StudyGoalRecord, StudyGoalRepository } from "@/lib/data/study-goal-contract";
import { createEmptyWeeks } from "@/lib/weekly-grading";
let records: StudyGoalRecord[] = [], failing = false, delayed = false;
const wait = () => new Promise((done) => setTimeout(done, delayed ? 700 : 20));
const repository: StudyGoalRepository = {
  async list(user) { const snapshot = records.filter((item) => item.userId === user); await wait(); if (failing) throw new Error("Repository test failure"); return snapshot; },
  async save(user, draft) { await wait(); if (failing) throw new Error("Repository test failure"); const item = { ...draft, id: user + JSON.stringify(draft.scope), userId: user, createdAt: "test", updatedAt: "test" }; records = [...records.filter((r) => r.id !== item.id), item]; return item; },
  async remove(user, id) { await wait(); if (failing) throw new Error("Repository test failure"); records = records.filter((r) => r.userId !== user || r.id !== id); }
};
export default function Page() {
  const [user, setUser] = useState("one");
  const [semester, setSemester] = useState(1);
  return <main className="mx-auto max-w-xl space-y-4 p-4">
    <button onClick={() => { failing = !failing; }}>Toggle failure</button>
    <button onClick={() => { delayed = !delayed; }}>Toggle delay</button>
    <button onClick={() => setUser((value) => value === "one" ? "two" : "one")}>Switch owner</button>
    <button onClick={() => setSemester((value) => value === 1 ? 2 : 1)}>Switch semester</button>
    <StudyGoalPanel userId={user} repository={repository} title="Repository panel" contextLabel={user + ":" + semester}
      scope={{ kind: "semester", academicYearId: "2026-2027", semester }}
      subjects={[{ id: "subject", kind: "weekly", credits: 5, gradebook: { weeks: createEmptyWeeks(), rk1: null, rk2: null, exam: null } }]} />
  </main>;
}
`, "utf8");
  const { rows: [personal] } = await queryAsUser(users[0], "insert into public.student_subjects(subject_id,academic_year,semester) values ('math','2026-2027',3) returning id");
  const { rows: [secondPersonal] } = await queryAsUser(users[0], "insert into public.student_subjects(subject_id,academic_year,semester) values ('math','2026-2027',4) returning id");
  await query("update public.student_subjects set title=$1 where id=$2", ["Оченьдлинноеназваниепредметадляпроверкипереносастрокимобильногоинтерфейса", personal.id]);
  const weeks = Array.from({ length: 15 }, (_, i) => ({ week_number: i + 1, lecture: i === 0 ? 50 : null, practice: i === 0 ? 50 : null, srsp: i === 0 ? 50 : null }));
  await queryAsUser(users[0], "select public.weekly_gradebook_save($1,$2::jsonb,null,null,null)", [personal.id, JSON.stringify(weeks)]);
  const facts = async () => (await query("select * from public.weekly_assessments where student_subject_id=$1 order by week_number", [personal.id])).rows;
  const before = await facts();
  next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", "3162"], {
    cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NEXT_PUBLIC_DATA_MODE: "supabase", NEXT_PUBLIC_SUPABASE_URL: api, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "local-test-key" },
  });
  next.stdout.on("data", (chunk) => { output += chunk; }); next.stderr.on("data", (chunk) => { output += chunk; });
  for (let i = 0; i < 120; i++) {
    if (next.exitCode !== null) throw new Error(output);
    try { if ((await fetch(base + "/login")).ok) break; } catch { /* starting */ }
    if (i === 119) throw new Error(output);
    await pause(500);
  }
  browser = await chromium.launch({ channel: process.env.STUDY_GOAL_BROWSER_CHANNEL ?? "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 360, height: 900 }, reducedMotion: "reduce" });
  await context.addCookies([sessionCookie(users[0], base)]);
  // Extend the existing local fixture's read transports without modifying shared tests.
  await context.route(api + "/rest/v1/**", async (route) => {
    const url = new URL(route.request().url());
    const table = url.pathname.split("/").at(-1);
    if (!["academic_years", "weekly_gradebooks", "weekly_assessments"].includes(table)) return route.continue();
    const rows = (await queryAsUser(users[0], `select * from public.${table}`)).rows.filter((row) => [...url.searchParams].every(([key, value]) => !value.startsWith("in.(") || value.slice(4, -1).split(",").includes(String(row[key]))));
    if (table === "academic_years") for (const row of rows) {
      row.starts_on = new Date(row.starts_on).toISOString().slice(0, 10);
      row.ends_on = new Date(row.ends_on).toISOString().slice(0, 10);
    }
    // Match PostgREST's JSON numbers; PGlite returns raw numeric columns as strings.
    if (table !== "academic_years") for (const row of rows) for (const key of ["lecture", "practice", "srsp", "rk1", "rk2", "exam"]) {
      if (row[key] !== undefined && row[key] !== null) row[key] = Number(row[key]);
    }
    await route.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": base }, body: JSON.stringify(rows) });
  });
  page = await context.newPage(); page.setDefaultTimeout(25_000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", async (response) => { if (!response.ok() && response.url().startsWith(api)) console.error(response.status(), response.url(), await response.text()); });
  const target = () => page.getByLabel("Цель GPA · от 0 до 4", { exact: true }).first();
  const calculate = () => page.getByRole("button", { name: "Рассчитать цель", exact: true }).first().click();
  async function overflow() {
    await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
    const fits = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    if (!fits) console.error(await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: innerWidth, scroll: scrollX, elements: [...document.querySelectorAll("body *")].filter((el) => {
      if (el.getBoundingClientRect().right + scrollX <= innerWidth) return false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) if (["auto", "hidden", "scroll"].includes(getComputedStyle(p).overflowX)) return false;
      return true;
    }).slice(0, 15).map((el) => ({ tag: el.tagName, class: el.className, text: el.textContent.slice(0, 120), right: el.getBoundingClientRect().right })) })));
    assert.ok(fits, "mobile overflow");
  }

  await page.goto(base + `/subjects/${personal.id}?year=2026-2027`);
  await target().waitFor();
  const forecast = page.getByRole("heading", { name: "Автоматический прогноз итога", exact: true }).locator("..");
  const forecastBefore = await forecast.innerText();
  await calculate();
  await page.getByRole("alert").filter({ hasText: "Введите GPA" }).waitFor();
  assert.equal(await target().evaluate((input) => document.activeElement === input), true);
  await target().fill("3,40"); await target().press("Enter");
  await page.getByRole("heading", { name: "Нужно улучшить будущие недели", exact: true }).waitFor();
  await page.getByText("Изменить сценарий будущих недель", { exact: true }).click();
  await page.getByLabel("Предполагаемый балл неизвестных недель · 0–100").fill("100"); await calculate();
  await page.getByRole("heading", { name: "Цель достижима при указанном сценарии", exact: true }).waitFor();
  assert.equal(await forecast.innerText(), forecastBefore);
  assert.deepEqual(await facts(), before);
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await mkdir("coverage/study-goals", { recursive: true });
    await page.screenshot({ path: `coverage/study-goals/subject-${width}.png`, fullPage: true });
    await overflow();
  }
  // Unsaved gradebook edits must not enter goal calculations.
  const planBefore = await page.getByText("Итог плана:", { exact: false }).innerText();
  await page.getByLabel("РК1 · отдельный балл", { exact: true }).fill("0");
  assert.equal(await page.getByText("Итог плана:", { exact: false }).innerText(), planBefore);
  await page.getByRole("button", { name: "Сохранить недельную ведомость", exact: true }).click();
  await page.getByText("Недельная ведомость сохранена. Итог и автоматический прогноз обновлены.", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Цель недостижима", exact: true }).waitFor();
  await page.goto(base + `/subjects/${secondPersonal.id}?year=2026-2027`);
  await target().waitFor(); assert.equal(await target().inputValue(), "");
  await page.goto(base + `/subjects/${personal.id}?year=2026-2027`);
  await target().waitFor(); assert.equal(await target().inputValue(), "");
  await page.getByRole("link", { name: "Все цели выбранного семестра" }).click();
  await page.getByLabel("Семестр", { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("semester"), "3");
  assert.equal(await target().inputValue(), "");
  await target().fill("3.4"); await calculate();
  await page.getByRole("heading", { name: "Недостаточно данных", exact: true }).waitFor();
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 900 }); await overflow();
    await page.screenshot({ path: `coverage/study-goals/goals-${width}.png`, fullPage: true });
  }
  await page.getByLabel("Семестр", { exact: true }).selectOption("4");
  assert.equal(await target().inputValue(), "");
  await target().fill("3"); await calculate();
  await page.getByRole("heading", { name: "Недостаточно данных", exact: true }).waitFor();
  await page.getByRole("button", { name: "Удалить черновик", exact: true }).first().click();
  assert.equal(await target().inputValue(), "");
  await page.getByLabel("Учебный год", { exact: true }).selectOption("2025-2026");
  await page.getByText("В этом учебном году нет личных предметов", { exact: false }).waitFor();
  await overflow();
  for (const path of ["/dashboard", "/progress"]) {
    await page.goto(base + path + "?year=2026-2027&semester=3");
    await target().waitFor(); await target().fill("3"); await calculate();
    await page.getByRole("heading", { name: "Цель GPA семестра", exact: true }).waitFor();
    assert.equal(await page.locator("#main-content").getByRole("alert").count(), 0);
    assert.match(await page.getByRole("link", { name: "Все цели выбранного семестра" }).getAttribute("href"), /year=2026-2027&semester=3/);
    for (const width of [320, 360]) { await page.setViewportSize({ width, height: 900 }); await overflow(); }
  }
  // Save real fixture facts, then verify achieved and impossible states on the real page.
  const completeWeeks = weeks.map((row) => ({ ...row, lecture: 70, practice: 70, srsp: 70 }));
  await queryAsUser(users[0], "select public.weekly_gradebook_save($1,$2::jsonb,70,70,70)", [personal.id, JSON.stringify(completeWeeks)]);
  await page.goto(base + `/subjects/${personal.id}?year=2026-2027`);
  await target().fill("0"); await calculate();
  await page.getByRole("heading", { name: "Цель достигнута", exact: true }).waitFor();
  await page.getByText("Нет оставшихся изменяемых значений", { exact: false }).waitFor();
  await target().fill("4"); await calculate();
  await page.getByRole("heading", { name: "Цель недостижима", exact: true }).waitFor();
  console.log("PASS real subject, dashboard, progress, goals; five statuses; contexts; facts; 320/360px");

  await page.goto(base + "/study-goals-ui-check");
  await page.getByRole("button", { name: "Сохранить цель", exact: true }).waitFor();
  await target().fill("3,4");
  await page.getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await page.getByText("Цель сохранена и перечитана.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Switch semester" }).click();
  await page.getByText("Цель ещё не задана.", { exact: false }).waitFor();
  assert.equal(await target().inputValue(), "");
  await page.getByRole("button", { name: "Switch semester" }).click();
  await page.waitForFunction(() => document.querySelector('input[name="target"]')?.value === "3.4");
  await page.getByRole("button", { name: "Toggle failure" }).click();
  await target().fill("3.5"); await page.getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Repository test failure" }).waitFor();
  assert.equal(await page.getByText("Цель сохранена и перечитана.", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Toggle failure" }).click();
  await page.getByRole("button", { name: "Повторить загрузку цели" }).click();
  await page.waitForFunction(() => document.querySelector('input[name="target"]')?.value === "3.4");
  await page.getByRole("button", { name: "Toggle delay" }).click();
  await target().fill("2.5"); await page.getByRole("button", { name: "Сохранить цель", exact: true }).click();
  await page.getByText("Загружаем или обновляем цель…", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Switch owner" }).click();
  await page.getByText("Цель ещё не задана.", { exact: false }).waitFor();
  await pause(1000); assert.equal(await target().inputValue(), "");
  await page.getByRole("button", { name: "Toggle delay" }).click();
  await page.getByRole("button", { name: "Switch owner" }).click();
  await page.waitForFunction(() => document.querySelector('input[name="target"]')?.value === "2.5");
  await page.getByRole("button", { name: "Удалить цель", exact: true }).click();
  await page.getByText("Цель удалена.", { exact: true }).waitFor();
  assert.equal(await target().inputValue(), "");
  assert.deepEqual(errors, []);
  console.log("PASS repository save/read/remove, errors/retry, late response after owner change; no runtime errors");
} catch (error) {
  if (page) console.error((await page.locator("body").innerText()).slice(-4000));
  console.error(output.slice(-6000)); throw error;
} finally {
  await browser?.close();
  if (created) {
    await unlink(harnessFile); await rmdir(harnessDirectory);
    // Let Next remove the temporary route from its generated type validators.
    if (next && next.exitCode === null) await fetch(base + "/study-goals-ui-check", { signal: AbortSignal.timeout(15_000) }).catch(() => {});
  }
  if (next && next.exitCode === null) { next.kill(); await Promise.race([new Promise((done) => next.once("exit", done)), pause(5000)]); }
  await fixture.close();
}

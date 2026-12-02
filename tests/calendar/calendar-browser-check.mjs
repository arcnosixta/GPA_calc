// Browser acceptance with real migrated PostgreSQL and role grants through the local fixture.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chromium } from "playwright";
import { createProfileFixture, sessionCookie, users } from "../profile/browser-fixture.mjs";

const appPort = 3162;
const fixture = await createProfileFixture({ appPort, apiPort: 3172 });
const { base, api, flags, query, queryAsUser } = fixture;
const calendarId = "central-2026-2027-example";
const termId = `${calendarId}-autumn`;
let next, browser, serverOutput = "";
const runtimeErrors = [];
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  await query("insert into public.moderator_groups(moderator_id,group_id) values ($1,'is-24-1')", [users[2]]);
  next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(appPort)], {
    cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NEXT_PUBLIC_DATA_MODE: "supabase", NEXT_PUBLIC_SUPABASE_URL: api, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "local-test-key" },
  });
  next.stdout.on("data", (chunk) => { serverOutput += chunk; });
  next.stderr.on("data", (chunk) => { serverOutput += chunk; });
  for (let attempt = 0; attempt < 120; attempt++) {
    if (next.exitCode !== null) throw new Error(serverOutput);
    try { if ((await fetch(base + "/login")).ok) break; } catch { /* Next is starting. */ }
    if (attempt === 119) throw new Error(serverOutput);
    await pause(500);
  }

  browser = await chromium.launch({ channel: process.env.CALENDAR_BROWSER_CHANNEL ?? "chrome", headless: true });
  async function openAs(user, path, timezoneId = "Pacific/Honolulu") {
    const context = await browser.newContext({ timezoneId, viewport: { width: 360, height: 900 } });
    await context.addCookies([sessionCookie(user, base)]);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => runtimeErrors.push(error.message));
    await page.goto(base + path);
    return page;
  }

  const management = "/management/semesters";
  const studentDashboard = "/dashboard?year=2026-2027";
  const moderator = await openAs(users[2], management);
  const calendar = moderator.getByRole("region", { name: "Академический календарь" });
  await calendar.getByRole("button", { name: "Изменить сроки семестра" }).click();
  await calendar.getByRole("group", { name: "Период семестра", exact: true }).getByLabel("Формат срока").selectOption("dates");
  await calendar.getByLabel("Период семестра: начало").fill("2026-09-01");
  await calendar.getByLabel("Период семестра: конец").fill("2026-11-30");
  await calendar.getByRole("group", { name: "Сессия", exact: true }).getByLabel("Формат срока").selectOption("dates");
  const sessionStart = calendar.getByLabel("Сессия: начало");
  const sessionEnd = calendar.getByLabel("Сессия: конец");
  assert.equal(await sessionStart.getAttribute("type"), "date");
  await sessionStart.fill("2026-12-01");
  await sessionStart.focus();
  for (let segment = 0; segment < 6; segment++) {
    if (await sessionEnd.evaluate((input) => input === document.activeElement)) break;
    await moderator.keyboard.press("Tab");
  }
  assert.equal(await sessionEnd.evaluate((input) => input === document.activeElement), true);
  await sessionEnd.fill("2026-11-29");
  await calendar.getByRole("button", { name: "Сохранить сроки семестра" }).click();
  await calendar.getByRole("alert").filter({ hasText: /Проверьте даты/ }).waitFor();
  await sessionEnd.fill("2026-12-15");
  flags.failCalendarWriteResponse = true;
  await calendar.getByRole("button", { name: "Сохранить сроки семестра" }).click();
  await calendar.getByRole("alert").filter({ hasText: /Сохранение пока не подтверждено/ }).waitFor();
  flags.failCalendarWriteResponse = false;
  const verified = await queryAsUser(users[0], "select starts_on::text,ends_on::text from public.calendar_periods where term_id=$1 and kind='session'", [termId]);
  assert.deepEqual(verified.rows, [{ starts_on: "2026-12-01", ends_on: "2026-12-15" }]);
  await calendar.getByRole("button", { name: "Перечитать сроки из базы" }).click();
  await calendar.getByText("Сроки этого семестра перечитаны из базы.", { exact: true }).waitFor();
  await calendar.getByText(/1–15 декабря 2026/).waitFor();
  for (const width of [320, 360]) {
    await moderator.setViewportSize({ width, height: 900 });
    assert.equal(await calendar.evaluate((element) => element.scrollWidth <= element.clientWidth), true, `Calendar fits ${width}px`);
  }

  const student = await openAs(users[0], studentDashboard);
  const published = student.getByRole("heading", { name: "Учебный календарь · 2026-2027" });
  await published.waitFor();
  const dates = student.getByText(/1–15 декабря 2026/);
  await dates.waitFor();
  await student.reload();
  await dates.waitFor();
  await student.goto(base + "/progress?year=2026-2027");
  await student.goBack();
  await dates.waitFor();
  await student.goto(base + management);
  await student.getByRole("heading", { name: "Раздел недоступен для этой роли" }).waitFor();

  const secondStudent = await openAs(users[1], studentDashboard, "Pacific/Kiritimati");
  await secondStudent.getByText(/1–15 декабря 2026/).waitFor();
  await secondStudent.getByText("7-я неделя", { exact: true }).first().waitFor();
  await secondStudent.getByText("Сроки не опубликованы", { exact: true }).first().waitFor();
  await secondStudent.goto(base + "/progress?year=2026-2027");

  const admin = await openAs(users[3], management);
  const adminCalendar = admin.getByRole("region", { name: "Академический календарь" });
  await adminCalendar.getByLabel("Вуз календаря").selectOption("central");
  await adminCalendar.getByRole("button", { name: "Изменить сроки семестра" }).click();
  await adminCalendar.getByRole("group", { name: "Сессия", exact: true }).getByLabel("Формат срока").selectOption("missing");
  await adminCalendar.getByRole("button", { name: "Сохранить сроки семестра" }).click();
  await adminCalendar.getByText("Сроки этого семестра сохранены в базе.", { exact: true }).waitFor();
  assert.equal((await query("select count(*)::int as count from public.calendar_periods where term_id=$1 and kind='session'", [termId])).rows[0].count, 0);
  await secondStudent.goBack();
  const secondTerm = secondStudent.getByRole("heading", { name: "Осенний семестр" }).locator("..");
  await secondTerm.getByText("Сроки не опубликованы", { exact: true }).waitFor();
  assert.deepEqual(runtimeErrors, []);
  console.log("PASS calendar browser: moderator write, confirmation recovery, DATE and week persistence, two students, timezone, refresh and Back, admin deletion, 320/360px and keyboard.");
} catch (error) {
  console.error(serverOutput);
  throw error;
} finally {
  await browser?.close();
  if (next && next.exitCode === null) {
    if (process.platform === "win32") {
      try { execFileSync("taskkill", ["/PID", String(next.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); }
      catch (error) { if (next.exitCode === null) throw error; }
    } else next.kill();
  }
  await fixture.close();
}

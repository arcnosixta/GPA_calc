// End-to-end local acceptance: real app, real migrated SQL, sharp and HTTP;
// only Supabase Auth and Storage transports are fixtures, not cloud acceptance.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";
import sharp from "sharp";
import { createProfileFixture, sessionCookie, users } from "./browser-fixture.mjs";

const fixture = await createProfileFixture();
const { base, api, query, queryAsUser, flags, calls } = fixture;
const mode = process.env.PROFILE_BROWSER_MODE ?? "dev";
let next, browser, serverOutput = "";
const runtimeErrors = [];
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#526e5a" } }).png().toBuffer();
const pixels = Buffer.concat([Buffer.alloc(32 * 32 * 3, 30), Buffer.alloc(32 * 32 * 3, 220)]);
const gif = await sharp(pixels, { raw: { width: 32, height: 64, channels: 3, pageHeight: 32 } }).gif({ delay: [100, 100] }).toBuffer();
try {
  next = spawn(process.execPath, ["node_modules/next/dist/bin/next", mode === "production" ? "start" : "dev", "--hostname", "127.0.0.1", "--port", "3142"], {
    cwd: process.cwd(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NEXT_PUBLIC_DATA_MODE: "supabase", NEXT_PUBLIC_SUPABASE_URL: api,
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "local-test-key", SUPABASE_SERVICE_ROLE_KEY: "fixture-service-role" },
  });
  next.stdout.on("data", (chunk) => { serverOutput += chunk; });
  next.stderr.on("data", (chunk) => { serverOutput += chunk; });
  for (let attempt = 0; attempt < 120; attempt++) {
    if (next.exitCode !== null) throw new Error(serverOutput);
    try { if ((await fetch(base + "/login")).ok) break; } catch { /* server starting */ }
    if (attempt === 119) throw new Error(serverOutput);
    await pause(500);
  }
  browser = await chromium.launch({ channel: process.env.PROFILE_BROWSER_CHANNEL ?? "chrome", headless: true });
  const context = await browser.newContext({ reducedMotion: "reduce", viewport: { width: 1100, height: 1000 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("response", async (response) => {
    if (response.url().includes("/api/profile/avatar") && !response.ok()) {
      console.log("Avatar response:", response.status(), await response.text().catch(() => "response unavailable"));
    }
  });
  page.setDefaultTimeout(20_000);
  async function login(user = users[0], url = "/profile") {
    await context.clearCookies();
    await context.addCookies([sessionCookie(user, base)]);
    await page.goto(base + url);
  }
  const saved = () => page.getByRole("region", { name: "Сохранённый профиль" });
  const experience = () => page.getByRole("region", { name: "Учебный опыт" });
  async function profileReady() {
    await page.getByRole("button", { name: "Применить оформление", exact: true }).waitFor();
  }
  async function buy(title, price) {
    await page.getByRole("button", { name: `Купить ${title} за ${price} coin`, exact: true }).click();
    await page.getByRole("button", { name: `Купить за ${price} coin`, exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await page.getByText("Покупка подтверждена", { exact: false }).waitFor();
  }
  async function selection(user = users[0]) {
    return (await query("select avatar_media_id,frame_item_id,board_item_id from private.profile_customizations where user_id=$1", [user])).rows[0];
  }
  async function apply() {
    await page.getByRole("button", { name: "Применить оформление", exact: true }).click();
    await page.getByText("Оформление сохранено", { exact: false }).waitFor();
  }
  await login(users[0], "/gamification?tab=shop");
  const shopTab = page.getByRole("tab", { name: "Магазин", exact: true, selected: true });
  await shopTab.waitFor();
  await page.reload();
  await shopTab.waitFor();
  await experience().getByText("50 XP", { exact: true }).first().waitFor();
  const refreshedXp = page.waitForResponse((response) => response.url().endsWith("/rpc/experience_summary") && response.ok());
  await buy("Рамка «Контур»", 30);
  assert.equal((await (await refreshedXp).json()).total_xp, 50);
  await buy("Доска «Тетрадь»", 60);
  await page.goto(base + "/profile");
  await profileReady();
  await experience().getByText("50 XP", { exact: true }).first().waitFor();
  await page.getByRole("radio", { name: "Рамка «Контур»", exact: false }).check();
  await page.getByRole("radio", { name: "Доска «Тетрадь»", exact: false }).check();
  await apply();
  assert.deepEqual(await selection(), { avatar_media_id: null, frame_item_id: "frame-mono", board_item_id: "board-notebook" });
  await page.reload(); await profileReady();
  assert.match(await saved().innerText(), /Контур/);
  await page.getByLabel("Имя", { exact: true }).fill("Обновлённый");
  await page.getByRole("button", { name: "Сохранить профиль", exact: true }).click();
  await saved().getByRole("heading", { name: "Обновлённый Тестовый", exact: true }).waitFor();
  await profileReady();
  assert.equal((await query("select first_name from public.profiles where id=$1", [users[0]])).rows[0].first_name, "Обновлённый");

  await page.getByLabel("Новое фото", { exact: true }).setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: png });
  await page.getByText("Фото проверено", { exact: false }).waitFor();
  assert.equal((await selection()).avatar_media_id, null, "Upload stages; it does not overwrite saved avatar");
  await apply();
  const firstMedia = (await selection()).avatar_media_id;
  assert.ok(firstMedia);
  await saved().getByRole("img", { name: /^Аватар:/ }).waitFor();
  assert.equal((await query("select coins,xp from private.quiz_wallets where user_id=$1", [users[0]])).rows[0].coins, 410);

  // Bytes win over extension/MIME, even through the actual Next.js endpoint.
  const forged = await context.request.post(base + "/api/profile/avatar", {
    headers: { Origin: base, "X-Profile-User": users[0], "Content-Type": "image/png" }, data: gif,
  });
  assert.equal(forged.status(), 403);
  assert.equal((await selection()).avatar_media_id, firstMedia);
  const wrongUser = await context.request.post(base + "/api/profile/avatar", {
    headers: { Origin: base, "X-Profile-User": users[1], "Content-Type": "image/png" }, data: png,
  });
  assert.equal(wrongUser.status(), 401);

  flags.failUpload = true;
  await page.getByLabel("Новое фото", { exact: true }).setInputFiles({ name: "retry.png", mimeType: "image/png", buffer: png });
  await page.getByRole("alert").first().waitFor();
  assert.equal((await selection()).avatar_media_id, firstMedia);
  assert.equal(await saved().getByRole("img", { name: /^Аватар:/ }).count(), 1);
  flags.failUpload = false;
  flags.failSave = true;
  await page.getByRole("button", { name: "Базовое оформление", exact: true }).click();
  await page.getByRole("button", { name: "Применить оформление", exact: true }).click();
  await page.getByRole("alert").first().waitFor();
  assert.equal((await selection()).frame_item_id, "frame-mono");
  assert.match(await saved().innerText(), /Контур/);
  flags.failSave = false;
  await page.reload(); await profileReady();

  await query("update public.cosmetic_items set is_active=false where id='frame-mono'");
  await page.reload(); await profileReady();
  await page.getByRole("radio", { name: "Рамка «Контур»", exact: false }).check();
  assert.equal(await page.getByRole("radio", { name: "Рамка «Контур»", exact: false }).isEnabled(), true);

  await page.getByRole("link", { name: "В магазин →", exact: true }).click();
  await shopTab.waitFor();
  await buy("GIF-аватар", 100);
  await page.goto(base + "/profile"); await profileReady();
  await page.getByLabel("Новое фото", { exact: true }).setInputFiles({ name: "animated.gif", mimeType: "image/gif", buffer: gif });
  await page.getByText("Фото проверено", { exact: false }).waitFor();
  await apply();
  const gifMedia = (await selection()).avatar_media_id;
  assert.notEqual(gifMedia, firstMedia);
  await page.waitForFunction(() => [...document.querySelectorAll("picture img")].some((img) => img.currentSrc.includes("poster.png")));
  assert.ok(calls.reads.some((path) => path.endsWith("poster.png")), "Reduced motion fetches static poster");
  const signedBefore = calls.signed;
  await pause(46_000);
  await page.waitForFunction(() => [...document.querySelectorAll("picture img")].every((img) => img.complete));
  for (let i = 0; i < 100 && calls.signed <= signedBefore; i++) await pause(50);
  assert.ok(calls.signed > signedBefore, "Expiring URLs are refreshed");
  flags.failImage = true;
  await page.reload(); await profileReady();
  await saved().getByRole("button", { name: "Повторить загрузку аватара" }).waitFor();
  assert.equal(await saved().getByRole("img", { name: /^Инициалы:/ }).count(), 1);
  flags.failImage = false;
  await saved().getByRole("button", { name: "Повторить загрузку аватара" }).click();
  await saved().getByRole("img", { name: /^Аватар:/ }).waitFor();
  assert.equal((await selection()).avatar_media_id, gifMedia);

  for (const width of [320, 360, 768, 1100]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `No horizontal scroll at ${width}px`);
  }
  await page.setViewportSize({ width: 360, height: 1000 });
  await mkdir(".next", { recursive: true });
  await page.screenshot({ path: ".next/qa-profile-mobile.png", fullPage: true });
  await page.getByRole("radio", { name: "Рамка «Контур»", exact: false }).focus();
  await page.keyboard.press("Space");
  assert.equal(await page.getByRole("radio", { name: "Рамка «Контур»", exact: false }).isChecked(), true);

  // Another browser session reads the same persisted appearance.
  const second = await browser.newContext({ reducedMotion: "reduce" });
  await second.addCookies([sessionCookie(users[0], base)]);
  const otherPage = await second.newPage();
  await otherPage.goto(base + "/profile");
  await otherPage.getByRole("region", { name: "Сохранённый профиль" }).getByRole("img", { name: /^Аватар:/ }).waitFor();
  await second.close();
  await page.getByRole("button", { name: "Снять аватар", exact: true }).click();
  await apply();
  assert.equal((await selection()).avatar_media_id, null);
  await page.getByRole("button", { name: "Базовое оформление", exact: true }).click();
  await apply();
  assert.deepEqual(await selection(), { avatar_media_id: null, frame_item_id: null, board_item_id: null });

  const { rows: [personal] } = await queryAsUser(users[0], `insert into public.student_subjects(subject_id,academic_year,semester)
    values ('math','2026-2027',3) on conflict (student_id,subject_id,academic_year,semester) do nothing returning id`);
  assert.ok(personal?.id);
  const weeks = Array.from({ length: 14 }, (_, index) => ({ week_number: index + 1, lecture: 100, practice: 100, srsp: 100 }));
  await queryAsUser(users[0], "select public.weekly_gradebook_save($1,$2::jsonb,100,100,null)", [personal.id, JSON.stringify(weeks)]);
  await page.goto(base + "/subjects/" + personal.id + "?year=2026-2027");
  await page.getByLabel("Сессия · отдельный балл", { exact: true }).fill("100");
  await page.getByRole("button", { name: "Сохранить недельную ведомость", exact: true }).click();
  await page.getByText("Недельная ведомость сохранена. Итог перечитан из базы.", { exact: true }).waitFor();
  await page.goto(base + "/profile");
  await profileReady();
  await experience().getByText("550 XP", { exact: true }).waitFor();
  await experience().getByText("500 XP", { exact: true }).waitFor();
  flags.failExperience = true;
  await page.reload();
  await experience().getByRole("alert").waitFor();
  assert.equal(await experience().getByText("0 XP", { exact: true }).count(), 0);
  flags.failExperience = false;
  await experience().getByRole("button", { name: "Обновить опыт" }).click();
  await experience().getByText("550 XP", { exact: true }).waitFor();

  for (const user of users.slice(1)) {
    await login(user); await profileReady();
    assert.equal(await saved().getByRole("img", { name: /^Аватар:/ }).count(), 0);
    assert.equal(await page.getByRole("radio", { name: "Рамка «Контур»", exact: false }).count(), 0);
  }
  await login(users[0]); await profileReady();
  await page.goto(base + "/gamification");
  await context.clearCookies(); await context.addCookies([sessionCookie(users[1], base)]);
  await page.goBack(); await profileReady();
  await experience().getByText("20 XP", { exact: true }).first().waitFor();
  assert.equal(await experience().getByText("550 XP", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("radio", { name: "Рамка «Контур»", exact: false }).count(), 0, "Back navigation must not restore account A inventory into B");
  const foreign = await context.request.get(base + "/api/profile/avatar?mediaId=" + gifMedia, { headers: { "X-Profile-User": users[1] } });
  assert.equal(foreign.status(), 404);
  flags.expireSession = true;
  const expired = await context.request.get(base + "/api/profile/avatar?mediaId=" + gifMedia, { headers: { "X-Profile-User": users[1] } });
  assert.equal(expired.status(), 401);
  assert.deepEqual(runtimeErrors, []);
  console.log(JSON.stringify({ status: "PASS", mode, database: "actual migrated PGlite", authAndStorage: "isolated HTTP fixtures", widths: [320,360,768,1100], runtimeErrors, uploads: calls.uploads, signedUrls: calls.signed, screenshot: ".next/qa-profile-mobile.png" }));
} catch (error) {
  console.error(serverOutput.slice(-6000));
  throw error;
} finally {
  await browser?.close();
  if (next?.pid) {
    try { if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(next.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); else next.kill(); } catch { /* exited */ }
  }
  await fixture.close();
}

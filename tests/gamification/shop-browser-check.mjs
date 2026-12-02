// Isolated browser + real migrated PostgreSQL (PGlite). Auth is a local fixture,
// not Supabase Auth. No cloud accounts, keys or records are used by this test.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { addUsers, applyFixture, counts, fund, pendingFinalRound, users, wallet } from "./shop-fixture.mjs";

const appPort = 3122, apiPort = 3132, cdpPort = 9252;
const browserMode = process.env.SHOP_BROWSER_MODE ?? "dev";
const base = `http://127.0.0.1:${appPort}`;
const db = new PGlite();
const fixtureDb = { query: (sql, params) => params ? db.query(sql, params) : db.exec(sql).then((results) => results.at(-1)) };
await applyFixture(fixtureDb);
await addUsers(fixtureDb);
await db.exec("update public.profiles set first_name='Покупатель', last_name='Тестовый', group_id='is-24-1'");
await fund(fixtureDb, users[0], 370, 0);
const priorDuel = await pendingFinalRound(fixtureDb);
await db.query("select private.quiz_finish($1)", [priorDuel]);
await fund(fixtureDb, users[1], 0, 20);
let owner = users[0], losePurchase = false, stallPurchase = false, failHome = false, slowHome = false;
let heartbeatCount = 0;
const purchases = [];
let sqlQueue = Promise.resolve();
function serial(action) {
  const next = sqlQueue.then(action);
  sqlQueue = next.catch(() => {});
  return next;
}
async function asUser(user, action) {
  await db.exec("begin");
  try {
    await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    await db.exec("set local role authenticated");
    const result = await action();
    await db.exec("commit");
    return result;
  } catch (error) { await db.exec("rollback"); throw error; }
}
function authUser(id) {
  return { id, email: "browser@example.test", aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "2026-12-02T00:00:00Z" };
}
const rpcArgs = {
  shop_home: [], shop_purchase: ["p_item_id", "p_request_id", "p_expected_price_coins"],
  experience_summary: [], gamification_home: [], gamification_set_ranking: ["p_enabled"],
  quiz_state: [], quiz_join: [], quiz_leave: [], quiz_answer: ["p_match_id", "p_round", "p_choice"],
};
const server = createServer(async (request, response) => {
  response.setHeader("Access-Control-Allow-Origin", base);
  response.setHeader("Access-Control-Allow-Headers", "apikey,authorization,content-type,x-client-info,accept,prefer,accept-profile,content-profile,range,x-supabase-api-version");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  response.setHeader("Content-Type", "application/json");
  if (request.method === "OPTIONS") { response.end(); return; }
  const json = (data, status = 200) => { response.statusCode = status; response.end(JSON.stringify(data)); };
  try {
    const url = new URL(request.url, `http://127.0.0.1:${apiPort}`);
    const token = request.headers.authorization?.replace(/^Bearer /, "");
    let user;
    try { user = JSON.parse(Buffer.from(token.split(".")[1], "base64url")).sub; } catch { /* fixture only */ }
    if (!users.includes(user)) { json({ message: "Fixture session required" }, 401); return; }
    if (url.pathname === "/auth/v1/user") { json(authUser(user)); return; }
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const name = url.pathname.split("/").pop();
    if (url.pathname.includes("/rpc/") && Object.hasOwn(rpcArgs, name)) {
      if (name === "shop_home" && failHome) { json({ message: "Fixture network failure" }, 503); return; }
      if (name === "shop_home" && slowHome) await new Promise((done) => setTimeout(done, 500));
      if (name === "quiz_state") heartbeatCount++;
      if (name === "shop_purchase") purchases.push({ user, ...body });
      const args = rpcArgs[name].map((key) => body[key]);
      const result = await serial(() => asUser(user, async () => (await db.query(
        `select public.${name}(${args.map((_, i) => `$${i + 1}`).join(",")}) as result`, args,
      )).rows[0].result));
      if (name === "shop_purchase" && stallPurchase) return; // Browser timeout must retain the committed request.
      if (name === "shop_purchase" && losePurchase) { json({ message: "Response lost after commit" }, 503); return; }
      json(result); return;
    }
    if (["profiles", "user_roles", "universities", "programs", "study_groups"].includes(name) && request.method === "GET") {
      const rows = await serial(() => asUser(user, async () => (await db.query(`select * from public.${name}`)).rows));
      const selected = rows.filter((row) => [...url.searchParams].every(([key, value]) => !value.startsWith("eq.") || String(row[key]) === value.slice(3)));
      json(request.headers.accept?.includes("vnd.pgrst.object") ? selected[0] : selected); return;
    }
    json({ message: "Unsupported test endpoint" }, 404);
  } catch (error) { console.error("Fixture request failed:", request.url, error.message); json({ code: error.code ?? "FIXTURE", message: error.message }, 400); }
});
await new Promise((done) => server.listen(apiPort, "127.0.0.1", done));
const profile = await mkdtemp(resolve(tmpdir(), "scholarpath-shop-browser-"));
let next, chrome, socket;
let serverOutput = "";
const runtimeErrors = [];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
try {
  next = spawn(process.execPath, ["node_modules/next/dist/bin/next", browserMode === "production" ? "start" : "dev", "--hostname", "127.0.0.1", "--port", String(appPort)], {
    cwd: process.cwd(), windowsHide: true,
    env: { ...process.env, NEXT_PUBLIC_DATA_MODE: "supabase", NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${apiPort}`, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "local-test-key" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  next.stdout.on("data", (chunk) => { serverOutput += chunk; });
  next.stderr.on("data", (chunk) => { serverOutput += chunk; });
  for (let attempt = 0; attempt < 120; attempt++) {
    if (next.exitCode !== null) throw new Error(serverOutput);
    try { if ((await fetch(base + "/login")).ok) break; } catch { /* starting */ }
    if (attempt === 119) throw new Error(serverOutput);
    await sleep(500);
  }
  chrome = spawn(process.env.CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, "about:blank",
  ], { windowsHide: true, stdio: "ignore" });
  let target;
  for (let attempt = 0; attempt < 60; attempt++) {
    try { target = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()).find((tab) => tab.type === "page"); if (target) break; } catch { /* starting */ }
    await sleep(250);
  }
  assert.ok(target, "Chrome debugging endpoint");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done) => socket.addEventListener("open", done, { once: true }));
  let sequence = 0;
  const waiting = new Map();
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "Runtime.exceptionThrown") runtimeErrors.push(message.params.exceptionDetails.text);
    const job = waiting.get(message.id);
    if (!job) return;
    clearTimeout(job.timer); waiting.delete(message.id);
    if (message.error) job.reject(message.error); else job.resolve(message.result);
  });
  function call(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`CDP timeout: ${method}`)), 20000);
      waiting.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }
  async function wait(expression) {
    for (let i = 0; i < 300; i++) { if (await evaluate(`Boolean(${expression})`)) return; await sleep(100); }
    throw new Error(`Missing: ${expression}\n${await evaluate("document.body.innerText")}`);
  }
  const text = (value) => wait(`document.body.innerText.includes(${JSON.stringify(value)})`);
  async function click(label) {
    await wait(`[...document.querySelectorAll('button')].some(el => el.textContent.trim() === ${JSON.stringify(label)} && !el.disabled && el.getClientRects().length)`);
    await evaluate(`[...document.querySelectorAll('button')].find(el => el.textContent.trim() === ${JSON.stringify(label)} && el.getClientRects().length).click()`);
  }
  async function buy(title, price) {
    const button = `[...document.querySelectorAll('button')].find(el => el.getAttribute('aria-label') === ${JSON.stringify(`Купить ${title} за ${price} coin`)} && !el.disabled)`;
    await wait(button);
    await evaluate(`${button}.click()`);
    await text("Подтвердите покупку");
    await click(`Купить за ${price} coin`);
  }
  async function login(user) {
    owner = user;
    const token = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url") + "." + Buffer.from(JSON.stringify({ sub: owner, exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url") + ".fixture";
    const session = { access_token: token, refresh_token: "fixture", expires_at: Math.floor(Date.now() / 1000) + 3600, expires_in: 3600, token_type: "bearer", user: authUser(owner) };
    await call("Network.clearBrowserCookies");
    await call("Network.setCookie", { name: "sb-127-auth-token", value: "base64-" + Buffer.from(JSON.stringify(session)).toString("base64url"), url: base + "/", path: "/" });
    await call("Page.navigate", { url: base + "/gamification" });
    await text("Учебные рейтинги");
    await click("Магазин");
    await text("Ваш баланс");
  }
  await call("Page.enable"); await call("Runtime.enable"); await call("Network.enable");
  await login(users[0]);
  await text("400 coin");
  await wait("[...document.querySelectorAll('button')].some(el => el.getAttribute('aria-label')?.startsWith('Купить Рамка') && !el.disabled)");
  await evaluate("[...document.querySelectorAll('button')].find(el => el.getAttribute('aria-label')?.startsWith('Купить Рамка') && !el.disabled).click()");
  await wait("document.activeElement.getAttribute('role') === 'dialog'");
  await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await wait("!document.querySelector('[role=dialog]')");
  await wait("document.activeElement.getAttribute('aria-label')?.startsWith('Купить Рамка') || document.activeElement.id === 'gamification-tab-shop'");
  await buy("Рамка «Контур»", 30);
  await text("370 coin");
  assert.equal((await counts(fixtureDb)).shop_purchases, 1);
  assert.equal((await wallet(fixtureDb)).xp, 50);

  // The server commits, but its response is lost. Reload must reuse that key.
  losePurchase = true;
  await buy("Рамка «Серебро»", 60);
  await wait("document.querySelector('[role=alert]')");
  const lost = purchases.at(-1);
  await login(users[1]);
  await text("0 coin");
  assert.ok(purchases.every((entry) => entry.user === users[0]), "No pending request transferred to another account");
  losePurchase = false;
  await login(users[0]);
  await text("310 coin");
  assert.equal(purchases.at(-1).p_request_id, lost.p_request_id);
  assert.equal((await counts(fixtureDb)).shop_purchases, 2);

  // A changed price requires a new explicit confirmation.
  await serial(() => db.exec("update public.cosmetic_items set price_coins=95 where id='frame-ruby'"));
  await buy("Рамка «Рубин»", 90);
  await text("Цена изменилась");
  await text("95 coin");
  assert.equal((await counts(fixtureDb)).shop_purchases, 2);
  const previousKey = purchases.at(-1).p_request_id;
  await buy("Рамка «Рубин»", 95);
  await text("215 coin");
  assert.notEqual(purchases.at(-1).p_request_id, previousKey);

  stallPurchase = true;
  await buy("Доска «Тетрадь»", 60);
  await text("Ответ не получен");
  const timedOut = purchases.at(-1);
  stallPurchase = false;
  await login(users[0]);
  await text("155 coin");
  assert.equal(purchases.at(-1).p_request_id, timedOut.p_request_id);
  assert.equal((await counts(fixtureDb)).shop_purchases, 4);

  await serial(() => db.exec("update public.cosmetic_items set is_active=false where id='frame-mono'"));
  await click("Обновить магазин");
  await text("Снят с продажи");
  assert.ok(await evaluate("[...document.querySelectorAll('a')].some(el=>el.textContent==='Применить в профиле' && el.getAttribute('href')==='/profile')"));

  // Quiz remains mounted and continues heartbeat while the shop tab is visible.
  await serial(() => asUser(users[0], () => db.query("select public.quiz_join()")));
  const duel = await serial(() => asUser(users[1], async () => (await db.query("select public.quiz_join() as state")).rows[0].state.match));
  assert.equal(duel.status, "active");
  const beats = heartbeatCount;
  await sleep(5500);
  assert.ok(heartbeatCount > beats, "Quiz heartbeat continues in shop");
  await click("Онлайн-дуэль");
  await text("Онлайн-дуэль");
  await click("Магазин");
  const ongoing = await serial(() => asUser(users[0], async () => (await db.query("select public.quiz_state() as state")).rows[0].state.match));
  assert.equal(ongoing.id, duel.id);
  assert.equal(ongoing.status, "active");
  // Place the real duel just before finalization; the browser heartbeat completes it.
  await serial(() => db.query(`update private.quiz_matches set round_number=10,
    round_starts_at=clock_timestamp()-interval '21 seconds',
    round_ends_at=clock_timestamp()-interval '1 second' where id=$1`, [duel.id]));
  await wait("[...document.querySelectorAll('dd')].some(el => el.textContent === '80 XP')");
  assert.deepEqual(await wallet(fixtureDb), { coins: 175, xp: 80 });
  for (const width of [320, 360, 768, 1024, 1440]) {
    await call("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
    assert.ok(await evaluate("document.documentElement.scrollWidth <= innerWidth + 1"), `No overflow ${width}`);
  }
  await evaluate("document.querySelector('[role=tab][aria-selected=true]').focus()");
  await call("Input.dispatchKeyEvent", { type: "keyDown", key: "Home", code: "Home" });
  await wait("document.activeElement.textContent === 'Рейтинги'");
  await call("Input.dispatchKeyEvent", { type: "keyDown", key: "End", code: "End" });
  await wait("document.activeElement.textContent === 'Магазин'");
  await text("Ваш баланс");
  await call("Emulation.setDeviceMetricsOverride", { width: 360, height: 1200, deviceScaleFactor: 1, mobile: false });
  await evaluate("window.scrollTo(0,0); new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
  const screenshot = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false, clip: { x: 0, y: 0, width: 360, height: 1200, scale: 1 } });
  await writeFile(".next/qa-coin-shop.png", Buffer.from(screenshot.data, "base64"));

  // Different account cannot inherit pending purchases, inventory or balance.
  await login(users[2]);
  await text("0 coin");
  await text("Недостаточно coin");
  assert.equal(await evaluate("[...document.querySelectorAll('a')].filter(el=>el.textContent==='Применить в профиле').length"), 0);
  await fund(fixtureDb, users[2], 100, 0);
  await click("Обновить магазин");
  await text("100 coin");
  await buy("Рамка «Серебро»", 60);
  await text("40 coin");
  await login(users[3]);
  await text("0 coin");
  await fund(fixtureDb, users[3], 100, 0);
  await click("Обновить магазин");
  await text("100 coin");
  await buy("Рамка «Серебро»", 60);
  await text("40 coin");

  failHome = true;
  await click("Обновить магазин");
  await wait("document.querySelector('[role=alert]')");
  failHome = false;
  await click("Обновить магазин");
  await text("40 coin");
  slowHome = true;
  await login(users[1]);
  await text("0 coin");
  slowHome = false;
  await serial(() => db.exec("update public.cosmetic_items set is_active=false"));
  await click("Обновить магазин");
  await text("Товаров пока нет");
  assert.deepEqual(runtimeErrors, []);
  console.log(JSON.stringify({ status: "PASS", database: "real migrated PGlite", auth: "isolated fixture", roles: 3, widths: [320,360,768,1024,1440], screenshot: ".next/qa-coin-shop.png", runtimeErrors }));
} catch (error) {
  console.error(serverOutput.slice(-6000));
  throw error;
} finally {
  socket?.close();
  for (const child of [chrome, next]) {
    if (!child?.pid) continue;
    try { if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); else child.kill(); } catch { /* already stopped */ }
  }
  await new Promise((done) => server.close(done));
  await sqlQueue;
  await db.close();
}

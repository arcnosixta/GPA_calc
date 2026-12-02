// Run after a build with NEXT_PUBLIC_DATA_MODE=demo (without changing .env.local).
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { chromium } from "playwright";

const base = "http://127.0.0.1:3144";
let server, browser, output = "";
try {
  server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "3144"], {
    windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NEXT_PUBLIC_DATA_MODE: "demo" },
  });
  server.stdout.on("data", (data) => { output += data; });
  server.stderr.on("data", (data) => { output += data; });
  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) throw new Error(output);
    try { if ((await fetch(base + "/login")).ok) break; } catch { /* starting */ }
    await new Promise((done) => setTimeout(done, 250));
  }
  browser = await chromium.launch({ channel: process.env.PROFILE_BROWSER_CHANNEL ?? "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 360, height: 900 } });
  const requests = [], errors = [];
  page.on("request", (request) => requests.push(request.url()));
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(base + "/login");
  await page.getByLabel("Email", { exact: true }).fill("profile-demo@example.test");
  await page.getByRole("button", { name: "Войти", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Настройка профиля" });
  await dialog.getByLabel("Имя", { exact: true }).fill("Демо");
  await dialog.getByLabel("Фамилия", { exact: true }).fill("Проверка");
  await dialog.getByLabel("Университет", { exact: true }).selectOption({ index: 1 });
  await dialog.getByLabel("Группа", { exact: true }).selectOption({ index: 1 });
  await dialog.getByRole("button", { name: "Перейти на главную" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.goto(base + "/profile");
  await page.getByRole("heading", { name: "Мой профиль", exact: true }).waitFor();
  await page.getByText("Личные и учебные данные текущего демосеанса.", { exact: true }).waitFor();
  await page.reload();
  await page.getByText("profile-demo@example.test", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Применить оформление" }).count(), 0);
  assert.equal(requests.some((url) => /\/api\/profile\/|\/rpc\/shop_/.test(url)), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
  assert.deepEqual(errors, []);
  console.log("PASS demo login, setup, private local profile, reload, 360px and no real inventory calls");
} catch (error) { console.error(output.slice(-3000)); throw error; }
finally {
  await browser?.close();
  if (server?.pid) {
    try { if (process.platform === "win32") execFileSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); else server.kill(); } catch { /* exited */ }
  }
}

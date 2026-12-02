import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./supabase-auth-form.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

function render(page, { enabled = "true", oauth, otp, verification, search = "" } = {}) {
  const calls = [], updates = [], destinations = [], hooks = [];
  const events = new Map(), timers = new Map();
  let cursor = 0, tree, effects, clock = Date.now(), timerId = 0;
  const call = (kind, fallback) => async (request) => {
    calls.push({ kind, request });
    if (kind === "google" && oauth) return await oauth;
    if (kind === "otp" && otp) return await otp;
    if (kind === "verify" && verification) return await verification;
    return fallback;
  };
  const auth = {
    signInWithOAuth: call("google", { data: { url: "https://google.test" }, error: null }),
    signInWithOtp: call("otp", { data: { user: null, session: null }, error: null }),
    verifyOtp: call("verify", { data: { session: {} }, error: null }),
    signInWithPassword: call("password", { error: null }),
    signUp: call("signup", { data: { session: null }, error: null }),
    signOut: call("logout", { error: null }),
    resetPasswordForEmail: call("recovery", { error: null }),
    updateUser: call("updatePassword", { error: null }),
    getUser: call("user", { data: { user: { id: "test-user" } }, error: null }),
  };
  const jsx = (type, props) => ({ type, props });
  const modules = {
    react: {
      useState(initial) {
        const index = cursor++;
        hooks[index] ??= { value: typeof initial === "function" ? initial() : initial };
        return [hooks[index].value, (next) => {
          hooks[index].value = typeof next === "function" ? next(hooks[index].value) : next;
          updates.push(hooks[index].value);
        }];
      },
      useRef(value) { const index = cursor++; hooks[index] ??= { current: value }; return hooks[index]; },
      useEffect(effect, dependencies) {
        const index = cursor++, previous = hooks[index];
        if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
          effects.push(() => { previous?.cleanup?.(); hooks[index] = { dependencies, cleanup: effect() }; });
        }
      },
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "next/navigation": { useRouter: () => ({ replace: (path) => destinations.push(path), refresh() {} }) },
    "@/components/ui": { Button() {}, Field() {}, Input() {} },
    "@/lib/supabase/client": { createBrowserSupabaseClient: () => ({ auth }) },
    "@/lib/supabase/config": { isSupabaseConfigured: () => true },
    "@/lib/data/errors": { dataErrorMessage: () => "Request failed", invalid: (message) => { throw new Error(message); } },
  };
  const context = createContext({
    exports: {}, require: (name) => modules[name],
    process: { env: { NEXT_PUBLIC_GOOGLE_AUTH_ENABLED: enabled } },
    Date: class extends Date { static now() { return clock; } },
    window: {
      location: { origin: "https://scholarpath.test", search },
      addEventListener: (name, callback) => events.set(name, callback),
      removeEventListener: (name) => events.delete(name),
      setInterval: (callback) => { timers.set(++timerId, callback); return timerId; },
      clearInterval: (id) => timers.delete(id),
    },
    URLSearchParams, queueMicrotask,
    FormData: class { constructor(fields) { this.fields = fields; } get(name) { return this.fields[name] ?? ""; } },
  });
  new Script(outputText).runInContext(context);
  function draw() {
    cursor = 0; effects = [];
    tree = context.exports.SupabaseAuthForm({ page });
    effects.forEach((effect) => effect());
    return tree;
  }
  function find(predicate, node = tree) {
    if (!node || typeof node !== "object") return undefined;
    if (Array.isArray(node)) return node.map((item) => find(predicate, item ?? null)).find(Boolean);
    return predicate(node) ? node : find(predicate, node.props?.children ?? null);
  }
  draw();
  return {
    calls, updates, events, destinations, draw,
    get form() { return tree; },
    input: (id) => find((node) => node.props?.id === id),
    button: (label) => find((node) => node.props?.children === label),
    fill(id, value) { const input = this.input(id); assert.ok(input, id); input.props.onChange({ target: { value } }); draw(); },
    async submit(fields = {}) { await tree.props.onSubmit({ preventDefault() {}, currentTarget: fields }); draw(); },
    async click(label) { const button = this.button(label); assert.ok(button, label); await button.props.onClick(); await new Promise((resolve) => setImmediate(resolve)); draw(); },
    advance(milliseconds) { clock += milliseconds; for (const callback of timers.values()) callback(); draw(); },
  };
}

test("Google is visible only with an explicit true flag on login and registration", () => {
  for (const page of ["login", "register"]) {
    assert.ok(render(page).button("Войти через Google"));
    for (const enabled of ["", "false", "1"]) assert.equal(render(page, { enabled }).button("Войти через Google"), undefined);
  }
  assert.equal(render("verifyEmail").button("Войти через Google"), undefined);
});
test("Google uses the callback and blocks concurrent Google and OTP requests", async () => {
  let finish;
  const view = render("login", { oauth: new Promise((resolve) => { finish = resolve; }) });
  view.fill("auth-email", "student@example.com");
  assert.equal(view.button("Войти через Google").props.type, "button");
  const pending = view.button("Войти через Google").props.onClick();
  await view.click("Войти через Google"); await view.submit();
  assert.equal(view.calls.length, 1);
  assert.equal(view.calls[0].request.provider, "google");
  assert.equal(view.calls[0].request.options.redirectTo, "https://scholarpath.test/auth/callback");
  finish({ data: { url: "https://google.test" }, error: null }); await pending;
  await view.click("Войти через Google"); assert.equal(view.calls.length, 1);
});
test("OTP requests synchronously block duplicate sends and Google", async () => {
  let finish;
  const view = render("login", { otp: new Promise((resolve) => { finish = resolve; }) });
  view.fill("auth-email", "student@example.com");
  const pending = view.form.props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await view.submit(); await view.click("Войти через Google");
  assert.equal(view.calls.length, 1); assert.equal(view.calls[0].kind, "otp");
  finish({ error: null }); await pending;
});
test("OAuth errors and browser Back allow manual retry", async () => {
  const failed = render("login", { oauth: Promise.resolve({ error: { code: "provider_disabled" } }) });
  await failed.click("Войти через Google"); await failed.click("Войти через Google"); assert.equal(failed.calls.length, 2);
  const view = render("login"); await view.click("Войти через Google");
  view.events.get("pageshow")({ persisted: true }); view.draw();
  await view.click("Войти через Google"); assert.equal(view.calls.length, 2);
});
test("OAuth callback errors explain Google failure", async () => {
  const view = render("login", { search: "?error=oauth" }); await Promise.resolve();
  assert.ok(view.updates.some((message) => typeof message === "string" && /вход через Google/i.test(message)));
});
test("OTP registration sends no password and only registration creates a user", async () => {
  for (const page of ["register", "login"]) {
    const view = render(page); view.fill("auth-email", "student@example.com");
    assert.equal(view.form.props.method, "post");
    assert.equal(view.input("auth-password"), undefined); await view.submit();
    assert.equal(view.calls[0].request.options.shouldCreateUser, page === "register");
    assert.equal(view.calls[0].request.password, undefined); assert.equal(view.input("auth-email").props.readOnly, true);
    assert.equal(view.input("auth-code").props.autoComplete, "one-time-code"); assert.equal(view.input("auth-code").props.inputMode, "numeric");
  }
});
test("switching methods cannot bypass an in-flight request or the email cooldown", async () => {
  let finish;
  const view = render("register", { otp: new Promise((resolve) => { finish = resolve; }) });
  view.fill("auth-email", "student@example.com");
  const pending = view.form.props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await view.click("Пароль"); assert.equal(view.input("auth-password"), undefined);
  finish({ error: null }); await pending; view.draw();
  await view.click("Пароль");
  assert.equal(view.button("Зарегистрироваться").props.disabled, true);
  await view.submit({ email: "student@example.com", password: "test-password" });
  await view.click("Письмо на email");
  assert.equal(view.button("Получить письмо для входа").props.disabled, true);
  await view.submit(); assert.equal(view.calls.length, 1);
});
test("verification blocks method changes and duplicate requests without an automatic retry", async () => {
  let finish;
  const view = render("login", { verification: new Promise((resolve) => { finish = resolve; }) });
  view.fill("auth-email", "student@example.com"); await view.click("У меня уже есть код"); view.fill("auth-code", "01234567");
  const pending = view.form.props.onSubmit({ preventDefault() {}, currentTarget: {} });
  await view.click("Пароль"); await view.click("Войти через Google"); await view.submit();
  assert.ok(view.input("auth-code")); assert.equal(view.input("auth-password"), undefined);
  assert.equal(view.calls.length, 1);
  finish({ error: { code: "otp_expired" } }); await pending; view.draw(); view.advance(60_000);
  assert.equal(view.calls.length, 1);
});
test("an eight-digit code with a leading zero verifies while resend is cooling down", async () => {
  const view = render("register"); view.fill("auth-email", "student@example.com"); await view.submit();
  assert.equal(view.button("Отправить письмо повторно").props.disabled, true);
  assert.equal(view.button("Подтвердить код и войти").props.disabled, false);
  await view.click("Отправить письмо повторно"); assert.equal(view.calls.length, 1);
  view.fill("auth-code", "01234567"); await view.submit();
  const verification = view.calls.find((call) => call.kind === "verify");
  assert.equal(verification.request.email, "student@example.com");
  assert.equal(verification.request.token, "01234567"); assert.equal(verification.request.type, "email");
  assert.deepEqual(view.destinations, ["/dashboard"]); assert.equal(view.input("auth-code").props.value, "");
});
test("an existing code remains usable after the email service refuses another send", async () => {
  const view = render("login", { otp: Promise.resolve({ error: { code: "over_email_send_rate_limit", status: 429 } }) });
  view.fill("auth-email", "student@example.com"); await view.submit();
  await view.click("У меня уже есть код"); view.fill("auth-code", "123456"); await view.submit();
  assert.equal(view.calls.filter((call) => call.kind === "verify").length, 1);
});
test("resend waits sixty seconds, clears an old code and never starts automatically", async () => {
  const view = render("register"); view.fill("auth-email", "student@example.com"); await view.submit();
  view.fill("auth-code", "123456"); view.advance(60_000);
  assert.equal(view.calls.length, 1); assert.equal(view.button("Отправить письмо повторно").props.disabled, false);
  await view.click("Отправить письмо повторно"); assert.equal(view.calls.length, 2); assert.equal(view.input("auth-code").props.value, "");
});
test("verification supports six to ten digits and rejects malformed codes before an API call", async () => {
  for (const token of ["123456", "12345678", "1234567890", "12345", "12345678901", "12345x"]) {
    const view = render("verifyEmail"); view.fill("auth-email", "student@example.com"); view.fill("auth-code", token); await view.submit();
    assert.equal(view.calls.filter((call) => call.kind === "verify").length, /^[0-9]{6,10}$/.test(token) ? 1 : 0);
  }
});
test("verify-email can verify directly and resends without creating accounts", async () => {
  const view = render("verifyEmail"); view.fill("auth-email", "student@example.com"); await view.click("Отправить письмо повторно");
  assert.equal(view.calls[0].request.options.shouldCreateUser, false);
});
test("changing the address clears the code and binds a new request to the new email", async () => {
  const view = render("register"); view.fill("auth-email", "first@example.com"); await view.submit(); view.fill("auth-code", "123456");
  await view.click("Изменить email"); assert.equal(view.input("auth-code"), undefined);
  view.fill("auth-email", "second@example.com"); view.advance(60_000); await view.submit();
  assert.equal(view.calls[1].request.email, "second@example.com"); assert.equal(view.input("auth-code").props.value, "");
});
test("password login and signup remain selectable, with no OTP request", async () => {
  for (const page of ["login", "register"]) {
    const view = render(page); await view.click("Пароль"); assert.ok(view.input("auth-password"));
    await view.submit({ email: "student@example.com", password: "test-password" });
    assert.equal(view.calls[0].kind, page === "login" ? "password" : "signup");
  }
});
test("recovery, password reset and logout keep their original APIs", async () => {
  const recovery = render("forgotPassword"); await recovery.submit({ email: "student@example.com" }); assert.equal(recovery.calls[0].kind, "recovery");
  const reset = render("resetPassword"); await Promise.resolve(); await reset.submit({ password: "test-password", repeat: "test-password" });
  assert.ok(reset.calls.some((call) => call.kind === "updatePassword"));
  const logout = render("logout"); await logout.submit(); assert.equal(logout.calls[0].kind, "logout");
});

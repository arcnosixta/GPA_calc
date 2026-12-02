"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Button, Field, Input } from "@/components/ui";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { isSupabaseConfigured } from "@/lib/supabase/config";
import { dataErrorMessage, invalid } from "@/lib/data/errors";

type AuthPage = "login" | "register" | "logout" | "verifyEmail" | "forgotPassword" | "resetPassword";
const actions = { login: "Войти", register: "Зарегистрироваться", logout: "Выйти", verifyEmail: "Отправить письмо повторно", forgotPassword: "Получить ссылку", resetPassword: "Обновить пароль" };

export function SupabaseAuthForm({ page }: { page: AuthPage }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [recoveryReady, setRecoveryReady] = useState(false);
  const [method, setMethod] = useState<"otp" | "password">("otp");
  const [email, setEmail] = useState("");
  const [sentTo, setSentTo] = useState("");
  const [enteringCode, setEnteringCode] = useState(page === "verifyEmail");
  const [code, setCode] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  const [cooldown, setCooldown] = useState(0);
  const cooldownUntil = useRef(0);
  const requestInFlight = useRef(false);
  const usesOtp = page === "verifyEmail" || (["login", "register"].includes(page) && method === "otp");
  const sendsEmail = (usesOtp && !enteringCode) || (!usesOtp && page === "register") || page === "forgotPassword";
  const hasEmailDelivery = usesOtp || ["register", "forgotPassword"].includes(page);
  const coolingDown = hasEmailDelivery && cooldown > 0;
  const googleEnabled = ["login", "register"].includes(page) && process.env.NEXT_PUBLIC_GOOGLE_AUTH_ENABLED === "true";
  useEffect(() => {
    if (!coolingDown) return;
    const timer = window.setInterval(() => {
      setCooldown(Math.max(0, Math.ceil((cooldownUntil.current - Date.now()) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [coolingDown]);

  function pauseEmailRequests() {
    cooldownUntil.current = Date.now() + 60_000;
    setCooldown(60);
  }

  function beginRequest() {
    if (requestInFlight.current) return false;
    requestInFlight.current = true;
    setBusy(true); setError(""); setMessage("");
    return true;
  }

  function finishRequest() {
    requestInFlight.current = false;
    setBusy(false);
  }

  function changeMethod(next: "otp" | "password") {
    if (requestInFlight.current) return;
    setMethod(next); setSentTo(""); setCode(""); setEnteringCode(false); setError(""); setMessage("");
  }

  async function sendCode() {
    if (cooldownUntil.current > Date.now() || !isSupabaseConfigured()) return;
    if (formRef.current?.querySelector<HTMLInputElement>("#auth-email")?.reportValidity() === false) return;
    if (!beginRequest()) return;
    try {
      const address = (sentTo || email).trim();
      if (!address) invalid("Укажите email для получения кода.");
      const { error } = await createBrowserSupabaseClient().auth.signInWithOtp({
        email: address,
        options: { shouldCreateUser: page === "register", emailRedirectTo: `${window.location.origin}/auth/callback` },
      });
      if (error) throw error;
      setEmail(address); setSentTo(address); setCode(""); setEnteringCode(true);
      pauseEmailRequests();
      setMessage("Запрос принят. Если для этого адреса доступен вход, проверьте письмо во входящих и папке «Спам».");
    } catch (cause) {
      const value = cause as { code?: string; status?: number } | null;
      if (value?.status === 429 || value?.code === "over_email_send_rate_limit") pauseEmailRequests();
      setError(dataErrorMessage(cause));
    } finally { finishRequest(); }
  }

  async function verifyCode() {
    if (!beginRequest()) return;
    try {
      const token = code.trim();
      if (!/^[0-9]{6,10}$/.test(token)) invalid("Введите код из письма целиком — от 6 до 10 цифр.");
      const address = (sentTo || email).trim();
      if (!address) invalid("Укажите email, на который пришёл код.");
      const { data, error } = await createBrowserSupabaseClient().auth.verifyOtp({ email: address, token, type: "email" });
      if (error) throw error;
      if (!data.session) invalid("Не удалось завершить вход. Проверьте код или запросите новый.");
      setCode("");
      router.replace("/dashboard"); router.refresh();
    } catch (cause) { setError(dataErrorMessage(cause)); }
    finally { finishRequest(); }
  }
  useEffect(() => {
    let active = true;
    const restorePage = (event: PageTransitionEvent) => {
      if (event.persisted) { requestInFlight.current = false; setBusy(false); setMessage(""); }
    };
    window.addEventListener("pageshow", restorePage);
    const params = new URLSearchParams(window.location.search);
    if (params.has("error")) queueMicrotask(() => {
      if (!active) return;
      if (params.get("error") === "oauth") setError("Не удалось завершить вход через Google. Повторите попытку или войдите по email.");
      else if (params.get("error") === "unavailable") setError("Сервис подтверждения недоступен. Повторите попытку.");
      else setError("Ссылка недействительна или истекла. Запросите новое письмо.");
    });
    if (page === "resetPassword" && isSupabaseConfigured()) {
      createBrowserSupabaseClient().auth.getUser().then(({ data, error }) => {
        if (!active) return;
        setRecoveryReady(Boolean(data.user) && !error);
        if (!data.user || error) setError("Откройте действующую ссылку восстановления из письма.");
      }).catch((error) => { if (active) setError(dataErrorMessage(error)); });
    }
    return () => { active = false; window.removeEventListener("pageshow", restorePage); };
  }, [page]);

  async function signInWithGoogle() {
    if (!googleEnabled || !isSupabaseConfigured() || !beginRequest()) return;
    try {
      const { data, error } = await createBrowserSupabaseClient().auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: `${window.location.origin}/auth/callback` },
      });
      if (error) throw error;
      if (!data.url) invalid("Не удалось открыть вход через Google. Повторите попытку.");
      setMessage("Открываем вход через Google…");
    } catch (error) {
      setError(dataErrorMessage(error));
      finishRequest();
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (usesOtp) {
      if (enteringCode) await verifyCode();
      else await sendCode();
      return;
    }
    if ((sendsEmail && cooldownUntil.current > Date.now()) || !beginRequest()) return;
    const fields = new FormData(event.currentTarget);
    try {
      const client = createBrowserSupabaseClient();
      const email = String(fields.get("email") ?? "").trim();
      const password = String(fields.get("password") ?? "");
      const callback = `${window.location.origin}/auth/callback`;
      if (page === "login") {
        const { error } = await client.auth.signInWithPassword({ email, password });
        if (error) throw error;
        router.replace("/dashboard"); router.refresh();
      } else if (page === "register") {
        const { data, error } = await client.auth.signUp({ email, password, options: { emailRedirectTo: callback } });
        if (error) throw error;
        pauseEmailRequests();
        if (data.session) { router.replace("/dashboard"); router.refresh(); }
        else setMessage("Проверьте почту и подтвердите email. Если аккаунт уже существует, попробуйте вход или восстановление пароля.");
      } else if (page === "logout") {
        const { error } = await client.auth.signOut({ scope: "local" });
        if (error) throw error;
        router.replace("/login"); router.refresh();
      } else if (page === "forgotPassword") {
        const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: `${callback}?next=/reset-password` });
        if (error) throw error;
        pauseEmailRequests();
        setMessage("Если аккаунт существует, письмо со ссылкой восстановления отправлено. Откройте ссылку в этом браузере.");
      } else {
        if (password !== fields.get("repeat")) invalid("Пароли не совпадают.");
        const { error } = await client.auth.updateUser({ password });
        if (error) throw error;
        setMessage("Пароль обновлён. Теперь можно открыть учебное пространство.");
      }
    } catch (error) {
      const value = error as { code?: string; status?: number } | null;
      if (sendsEmail && (value?.status === 429 || value?.code === "over_email_send_rate_limit")) pauseEmailRequests();
      setError(dataErrorMessage(error));
    } finally { finishRequest(); }
  }

  const action = usesOtp ? enteringCode ? "Подтвердить код и войти" : "Получить письмо для входа" : actions[page];
  return <form ref={formRef} method="post" onSubmit={submit} className="space-y-4">
    {!isSupabaseConfigured() && <p role="alert">Подключение Supabase не настроено. Обратитесь к администратору.</p>}
    {["login", "register"].includes(page) && <div role="group" aria-label="Способ входа" className="grid grid-cols-2 gap-3">
      <Button type="button" variant={method === "otp" ? "primary" : "secondary"} aria-pressed={method === "otp"} disabled={busy} onClick={() => changeMethod("otp")}>Письмо на email</Button>
      <Button type="button" variant={method === "password" ? "primary" : "secondary"} aria-pressed={method === "password"} disabled={busy} onClick={() => changeMethod("password")}>Пароль</Button>
    </div>}
    {usesOtp && <p className="text-sm leading-6 text-muted">{enteringCode ? "Введите код из последнего письма. Проверить его можно сразу, пока действует пауза повторной отправки." : "Укажите email, чтобы получить письмо со ссылкой или одноразовым кодом."}</p>}
    {page === "logout" && <p>Завершить сеанс на этом устройстве?</p>}
    {!["logout", "resetPassword"].includes(page) && <Field htmlFor="auth-email" label="Email"><Input id="auth-email" name="email" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} readOnly={usesOtp && Boolean(sentTo)} disabled={busy} /></Field>}
    {usesOtp && enteringCode && <Field htmlFor="auth-code" label="Код из письма" hint="Введите все цифры кода из последнего письма.">
      <Input id="auth-code" name="code" type="text" inputMode="numeric" autoComplete="one-time-code" required minLength={6} maxLength={10} pattern="[0-9]{6,10}" value={code}
        onChange={(event) => setCode(event.target.value.replace(/\s/g, ""))} disabled={busy} aria-describedby="auth-code-hint" />
    </Field>}
    {usesOtp && enteringCode && <p className="text-sm leading-6 text-muted">Если в письме пришла ссылка, откройте её в этом браузере для входа.</p>}
    {!usesOtp && ["login", "register", "resetPassword"].includes(page) && <Field htmlFor="auth-password" label={page === "resetPassword" ? "Новый пароль" : "Пароль"} hint={page === "login" ? undefined : "Минимум 8 символов."}>
      <Input id="auth-password" name="password" type="password" autoComplete={page === "login" ? "current-password" : "new-password"} required minLength={page === "login" ? 1 : 8} disabled={busy} />
    </Field>}
    {page === "resetPassword" && <Field htmlFor="auth-repeat" label="Повторите пароль"><Input id="auth-repeat" name="repeat" type="password" autoComplete="new-password" required minLength={8} disabled={busy} /></Field>}
    {error && <p role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {coolingDown && <p id="email-cooldown" className="text-sm text-muted">Пауза перед новым запросом письма — {cooldown} с. Проверьте входящие и папку «Спам». При лимите сервиса ожидание может быть дольше.</p>}
    <Button type="submit" className="w-full" aria-describedby={sendsEmail && coolingDown ? "email-cooldown" : undefined} disabled={busy || (sendsEmail && coolingDown) || !isSupabaseConfigured() || (page === "resetPassword" && !recoveryReady)}>{busy ? "Подождите…" : action}</Button>
    {usesOtp && enteringCode && <div className="flex flex-wrap gap-3">
      <Button type="button" variant="secondary" disabled={busy || coolingDown || !isSupabaseConfigured()} onClick={() => { void sendCode(); }}>Отправить письмо повторно</Button>
      {sentTo && <Button type="button" variant="ghost" disabled={busy} onClick={() => { setSentTo(""); setCode(""); setEnteringCode(page === "verifyEmail"); setError(""); setMessage(""); }}>Изменить email</Button>}
    </div>}
    {usesOtp && !enteringCode && <Button type="button" variant="ghost" disabled={busy} onClick={() => { setEnteringCode(true); setError(""); setMessage(""); }}>У меня уже есть код</Button>}
    {googleEnabled && <Button type="button" variant="secondary" className="w-full" onClick={signInWithGoogle} disabled={busy || !isSupabaseConfigured()}>Войти через Google</Button>}
    {page === "resetPassword" && message && <a className="block underline" href="/dashboard">Открыть учебное пространство</a>}
  </form>;
}

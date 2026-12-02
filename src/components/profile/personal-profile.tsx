"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { SupabaseProfileForm } from "@/components/auth/supabase-profile-form";
import { Button, Card, Field } from "@/components/ui";
import { getCosmeticAsset } from "@/lib/cosmetics";
import { readShop, type CosmeticItem, type ShopState } from "@/lib/data/economy";
import type { Account, ProfileCatalog } from "@/lib/data/profile";
import {
  discardProfileAvatar, profileCosmeticsError, readProfileCustomization, saveProfileCustomization, uploadProfileAvatar,
  type ProfileCustomization, type ProfileSelection,
} from "@/lib/data/profile-cosmetics";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { ProfileAvatar } from "./profile-avatar";

const baseSelection: ProfileSelection = { avatar_media_id: null, frame_item_id: null, board_item_id: null };
const selectionOf = (home: ProfileCustomization): ProfileSelection => ({ avatar_media_id: home.avatar_media_id, frame_item_id: home.frame_item_id, board_item_id: home.board_item_id });
const sameSelection = (left: ProfileSelection, right: ProfileSelection) => left.avatar_media_id === right.avatar_media_id && left.frame_item_id === right.frame_item_id && left.board_item_id === right.board_item_id;
type LoadedProfile = { home: ProfileCustomization; shop: ShopState };

export function PersonalProfile({ account, catalog, onProfileSaved, experience }: {
  account: Account; catalog: ProfileCatalog; onProfileSaved: (profile: Account["profile"]) => void;
  /** Integration slot for Kanat's ExperienceCard; this component never calculates XP. */
  experience?: ReactNode;
}) {
  const userId = account.user.id;
  const name = `${account.profile.first_name} ${account.profile.last_name}`.trim();
  const group = catalog.groups.find((item) => item.id === account.profile.group_id);
  const universityId = catalog.programs.find((item) => item.id === group?.program_id)?.university_id;
  const university = catalog.universities.find((item) => item.id === universityId)?.name;
  const [loaded, setLoaded] = useState<LoadedProfile | null>(null);
  const [draft, setDraft] = useState<ProfileSelection>(baseSelection);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const generation = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const temporaryMedia = useRef(new Set<string>());
  const fileInput = useRef<HTMLInputElement>(null);
  const draftRef = useRef<ProfileSelection>(baseSelection);
  const confirmedSelection = useRef<ProfileSelection | null>(null);
  const updateDraft = useCallback((next: ProfileSelection) => {
    draftRef.current = next; setDraft(next);
  }, []);

  const reload = useCallback(async (preserveDraft = false) => {
    if (busyRef.current) return;
    const request = ++generation.current;
    activeRequest.current?.abort();
    const controller = new AbortController(); activeRequest.current = controller;
    setLoading(true); setError("");
    try {
      const [home, shop] = await Promise.all([readProfileCustomization(userId, controller.signal), readShop(controller.signal, userId)]);
      if (request !== generation.current) return;
      const keepDraft = preserveDraft && confirmedSelection.current !== null && !sameSelection(draftRef.current, confirmedSelection.current);
      confirmedSelection.current = selectionOf(home);
      setLoaded({ home, shop }); setHidden(false);
      if (!keepDraft) updateDraft(selectionOf(home));
    } catch (failure) {
      if (request === generation.current && !controller.signal.aborted) setError(profileCosmeticsError(failure));
    } finally { if (request === generation.current) setLoading(false); }
  }, [userId, updateDraft]);

  useEffect(() => {
    let active = true;
    const initial = setTimeout(() => void reload(), 0);
    const subscription = createBrowserSupabaseClient().auth.onAuthStateChange((_event, session) => {
      if (session?.user.id !== userId) {
        generation.current++; activeRequest.current?.abort();
        setHidden(true); setLoaded(null); updateDraft(baseSelection); confirmedSelection.current = null; setError(""); setMessage("");
      }
    }).data.subscription;
    const refresh = () => { if (active && document.visibilityState === "visible") void reload(true); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const requests = generation;
    const pending = activeRequest;
    return () => {
      active = false; clearTimeout(initial); requests.current++; pending.current?.abort(); subscription.unsubscribe();
      window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh);
    };
  }, [reload, userId, updateDraft]);

  function begin() {
    if (busyRef.current) return null;
    busyRef.current = true; setBusy(true); setError(""); setMessage("");
    activeRequest.current?.abort();
    const controller = new AbortController(); activeRequest.current = controller;
    return { request: ++generation.current, controller };
  }
  function finish(request: number) {
    if (request === generation.current) { busyRef.current = false; setBusy(false); setLoading(false); }
  }
  async function cleanup(mediaId: string | null) {
    if (!mediaId || !temporaryMedia.current.has(mediaId)) return;
    await discardProfileAvatar(userId, mediaId);
    temporaryMedia.current.delete(mediaId);
  }
  async function upload(file: File) {
    const work = begin(); if (!work) return;
    const previousDraft = draft.avatar_media_id;
    let uploaded: string | null = null;
    let previewReady = false;
    try {
      const mediaId = await uploadProfileAvatar(userId, file, work.controller.signal);
      uploaded = mediaId;
      temporaryMedia.current.add(mediaId);
      const home = await readProfileCustomization(userId, work.controller.signal);
      if (work.request !== generation.current) return;
      if (!home.media.some((media) => media.id === mediaId)) throw new Error("PROFILE_MEDIA_NOT_OWNED");
      confirmedSelection.current = selectionOf(home);
      setLoaded((current) => current ? { ...current, home } : current);
      updateDraft({ ...draftRef.current, avatar_media_id: mediaId }); previewReady = true;
      setMessage("Фото проверено. Нажмите «Применить оформление», чтобы сохранить выбор.");
      if (previousDraft !== mediaId) await cleanup(previousDraft);
    } catch (failure) {
      if (work.request === generation.current && !work.controller.signal.aborted) setError(profileCosmeticsError(failure));
    } finally {
      // A registered file whose verification read failed must not be left as an
      // unreachable preview. The server refuses deletion if it was ever applied.
      if (uploaded && !previewReady) {
        try { await cleanup(uploaded); } catch { /* A later retry may safely discard this owner's staged resource. */ }
      }
      finish(work.request); if (fileInput.current) fileInput.current.value = "";
    }
  }
  async function apply() {
    const work = begin(); if (!work) return;
    try {
      const home = await saveProfileCustomization(userId, draft, work.controller.signal);
      if (work.request !== generation.current) return;
      confirmedSelection.current = selectionOf(home);
      setLoaded((current) => current ? { ...current, home } : current); updateDraft(selectionOf(home));
      if (home.avatar_media_id) temporaryMedia.current.delete(home.avatar_media_id);
      setMessage("Оформление сохранено в аккаунте.");
    } catch (failure) {
      if (work.request === generation.current && !work.controller.signal.aborted) setError(profileCosmeticsError(failure));
    } finally { finish(work.request); }
  }
  async function replaceDraft(next: ProfileSelection) {
    const previousDraft = draft.avatar_media_id;
    updateDraft(next); setMessage(""); setError("");
    if (previousDraft !== next.avatar_media_id) {
      try { await cleanup(previousDraft); } catch (failure) { setError(profileCosmeticsError(failure)); }
    }
  }

  if (hidden) return <p role="status">Проверяем текущий аккаунт…</p>;
  const items = loaded?.shop.items ?? [];
  const owned = items.filter((item) => loaded?.shop.owned_item_ids.includes(item.id));
  const dirty = loaded ? !sameSelection(draft, loaded.home) : false;
  return <div className="min-w-0 space-y-6">
    <ProfileSurface label="Сохранённый профиль" userId={userId} name={name} selection={loaded?.home ?? baseSelection} items={items}>
      <div className="min-w-0 space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wider opacity-70">Личный кабинет</p>
        <h2 className="break-words text-2xl font-semibold">{name || "Ваш профиль"}</h2>
        <p className="break-words text-sm">{university ?? "Университет не выбран"}{group ? ` · ${group.name}` : ""}</p>
        <p className="text-sm opacity-75">{{ student: "Студент", moderator: "Модератор", admin: "Администратор" }[account.role]}</p>
      </div>
    </ProfileSurface>

    {experience}

    <div className="grid min-w-0 gap-6 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <Card className="min-w-0 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0"><h2 className="text-xl font-semibold">Оформление профиля</h2><p className="mt-1 text-sm text-muted">Выберите своё фото, рамку и поверхность профиля.</p></div>
          <Link href="/gamification?tab=shop" className="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">В магазин →</Link>
        </div>
        {loading && <p role="status" className="text-sm text-muted">Загружаем оформление и покупки…</p>}
        {loaded && <>
          <ProfileSurface label="Предпросмотр оформления" userId={userId} name={name} selection={draft} items={items} small>
            <div className="min-w-0 space-y-1"><p className="font-semibold">Предпросмотр</p><p className="break-words text-sm">{name}</p><p className="text-xs opacity-75">{dirty ? "Ещё не сохранено" : "Совпадает с сохранённым"}</p></div>
          </ProfileSurface>
          <fieldset disabled={busy || loading} className="min-w-0 space-y-6">
            <legend className="sr-only">Выбор оформления</legend>
            <div className="min-w-0 space-y-3">
              <Field htmlFor="profile-avatar-file" label="Новое фото" hint="До 5 МиБ. JPEG/PNG — до 1024 × 1024; GIF — до 512 × 512 и 100 кадров.">
                <input ref={fileInput} id="profile-avatar-file" type="file" accept="image/jpeg,image/png,image/gif" aria-describedby="profile-avatar-file-hint" className="block w-full min-w-0 max-w-full rounded-lg border border-border bg-surface p-2 text-sm file:mr-2 file:rounded file:border-0 file:bg-zinc-100 file:px-2 file:py-2 file:text-zinc-900"
                  onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void upload(file); }} />
              </Field>
              <p className="text-sm text-muted">{loaded.home.gif_allowed ? "GIF-разрешение куплено навсегда. Смена фото бесплатна." : <>Статичное фото бесплатно. Для GIF нужно <Link href="/gamification?tab=shop" className="underline">купить разрешение</Link>.</>}</p>
              <Button variant="secondary" disabled={!draft.avatar_media_id} onClick={() => void replaceDraft({ ...draft, avatar_media_id: null })}>Снять аватар</Button>
            </div>
            <CosmeticChoices title="Рамка" name="profile-frame" kind="avatar_frame" items={owned} value={draft.frame_item_id} saved={loaded.home.frame_item_id}
              onChange={(frame_item_id) => { updateDraft({ ...draftRef.current, frame_item_id }); setMessage(""); }} />
            <CosmeticChoices title="Доска профиля" name="profile-board" kind="profile_board" items={owned} value={draft.board_item_id} saved={loaded.home.board_item_id}
              onChange={(board_item_id) => { updateDraft({ ...draftRef.current, board_item_id }); setMessage(""); }} />
            <div className="flex flex-wrap gap-2 border-t border-border pt-5">
              <Button disabled={!dirty || busy} onClick={() => void apply()}>{busy ? "Сохраняем…" : "Применить оформление"}</Button>
              <Button variant="secondary" disabled={!dirty} onClick={() => void replaceDraft(selectionOf(loaded.home))}>Отменить изменения</Button>
              <Button variant="ghost" onClick={() => void replaceDraft(baseSelection)}>Базовое оформление</Button>
            </div>
          </fieldset>
        </>}
        {error && <div role="alert" className="space-y-3 text-sm"><p>{error}</p><p>Последний подтверждённый вид показан выше.</p><Button variant="secondary" disabled={busy} onClick={() => void reload()}>Перечитать профиль</Button></div>}
        {message && <p role="status" className="text-sm">{message}</p>}
      </Card>
      <Card className="min-w-0 space-y-5 self-start">
        <div><h2 className="text-xl font-semibold">Личные данные</h2><p className="mt-2 break-all text-sm text-muted">{account.user.email}</p></div>
        <SupabaseProfileForm account={account} catalog={catalog} onSaved={onProfileSaved} />
        <p className="text-sm text-muted">Изменение группы сохраняет прошлые предметы и оценки.</p>
      </Card>
    </div>
  </div>;
}

function ProfileSurface({ label, userId, name, selection, items, children, small = false }: {
  label: string; userId: string; name: string; selection: ProfileSelection; items: CosmeticItem[]; children: ReactNode; small?: boolean;
}) {
  const frame = items.find((item) => item.id === selection.frame_item_id && item.kind === "avatar_frame");
  const board = items.find((item) => item.id === selection.board_item_id && item.kind === "profile_board");
  const frameClass = frame ? getCosmeticAsset(frame.asset_key)?.frameClassName : undefined;
  const boardClass = board ? getCosmeticAsset(board.asset_key)?.boardClassName : undefined;
  return <section aria-label={label} className={`min-w-0 overflow-hidden ${boardClass ?? "rounded-xl border border-border bg-surface text-foreground"}`}>
    <div className="flex min-w-0 flex-wrap items-center gap-5 p-5 sm:p-6">
      <ProfileAvatar userId={userId} mediaId={selection.avatar_media_id} name={name} frameClassName={frameClass} small={small} />
      {children}
    </div>
    <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 px-5 py-3 text-xs opacity-80 sm:px-6"><span>{frame?.title ?? "Без рамки"}</span><span>{board?.title ?? "Базовая доска"}</span></div>
  </section>;
}

function CosmeticChoices({ title, name, kind, items, value, saved, onChange }: {
  title: string; name: string; kind: "avatar_frame" | "profile_board"; items: CosmeticItem[]; value: string | null; saved: string | null; onChange: (value: string | null) => void;
}) {
  const owned = items.filter((item) => item.kind === kind);
  const options = [{ id: "", title: kind === "avatar_frame" ? "Без рамки" : "Базовая доска", is_active: true }, ...owned];
  return <fieldset className="min-w-0 space-y-3">
    <legend className="font-semibold">{title}</legend>
    <div className="grid min-w-0 gap-2 sm:grid-cols-2">{options.map((item) => <label key={item.id} className={`flex min-h-14 min-w-0 cursor-pointer items-start gap-3 rounded-lg border p-3 ${value === (item.id || null) ? "border-zinc-900 bg-zinc-50" : "border-border"}`}>
      <input type="radio" name={name} value={item.id} checked={value === (item.id || null)} onChange={() => onChange(item.id || null)} className="mt-1 shrink-0 accent-zinc-900" />
      <span className="min-w-0 break-words text-sm"><span>{item.title}</span>{saved === (item.id || null) && <span className="mt-1 block text-xs text-muted">Сохранено</span>}{!item.is_active && <span className="mt-1 block text-xs text-muted">Куплено · архив</span>}</span>
    </label>)}</div>
    {!owned.length && <p className="text-sm text-muted">Пока нет купленных {kind === "avatar_frame" ? "рамок" : "досок"}. <Link href="/gamification?tab=shop" className="underline">Выбрать в магазине</Link></p>}
  </fieldset>;
}

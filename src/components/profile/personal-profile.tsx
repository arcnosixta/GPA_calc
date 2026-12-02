"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { SupabaseProfileForm } from "@/components/auth/supabase-profile-form";
import { Button, Card, Field } from "@/components/ui";
import { readShop, type ShopState } from "@/lib/data/economy";
import type { Account, ProfileCatalog } from "@/lib/data/profile";
import {
  discardProfileAvatar, profileCosmeticsError, readProfileCustomization, saveProfileCustomization, uploadProfileAvatar,
  type ProfileCustomization, type ProfileSelection,
} from "@/lib/data/profile-cosmetics";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { ProfileHeader } from "./profile-header";
import { ProfileDisplays } from "./profile-displays";
import { readPublicProfile, type PublicProfile } from "@/lib/data/profile-cosmetics";

const baseSelection: ProfileSelection = { avatar_media_id: null, frame_item_id: null, board_item_id: null, banner_media_id: null, display_item_ids: [] };
const selectionOf = (home: ProfileCustomization): ProfileSelection => ({ avatar_media_id: home.avatar_media_id, frame_item_id: home.frame_item_id,
  board_item_id: home.board_item_id, banner_media_id: home.banner_media_id ?? null,
  display_item_ids: home.display_item_ids ?? (home.board_item_id ? [home.board_item_id] : []) });
const sameSelection = (left: ProfileSelection, right: ProfileSelection) => left.avatar_media_id === right.avatar_media_id && left.frame_item_id === right.frame_item_id &&
  (left.banner_media_id ?? null) === (right.banner_media_id ?? null) && JSON.stringify(left.display_item_ids ?? []) === JSON.stringify(right.display_item_ids ?? []);
type LoadedProfile = { home: ProfileCustomization; shop: ShopState; publicProfile: PublicProfile };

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
  const [customizing, setCustomizing] = useState(false);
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
      const [home, shop, publicProfile] = await Promise.all([readProfileCustomization(userId, controller.signal), readShop(controller.signal, userId), readPublicProfile(userId, controller.signal)]);
      if (request !== generation.current) return;
      const keepDraft = preserveDraft && confirmedSelection.current !== null && !sameSelection(draftRef.current, confirmedSelection.current);
      confirmedSelection.current = selectionOf(home);
      setLoaded({ home, shop, publicProfile }); setHidden(false);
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
  async function upload(file: File, purpose: "avatar" | "banner" = "avatar") {
    const work = begin(); if (!work) return;
    const previousDraft = purpose === "avatar" ? draft.avatar_media_id : draft.banner_media_id ?? null;
    let uploaded: string | null = null;
    let previewReady = false;
    try {
      const mediaId = await uploadProfileAvatar(userId, file, work.controller.signal, purpose);
      uploaded = mediaId;
      temporaryMedia.current.add(mediaId);
      const home = await readProfileCustomization(userId, work.controller.signal);
      if (work.request !== generation.current) return;
      if (!home.media.some((media) => media.id === mediaId)) throw new Error("PROFILE_MEDIA_NOT_OWNED");
      confirmedSelection.current = selectionOf(home);
      setLoaded((current) => current ? { ...current, home } : current);
      updateDraft({ ...draftRef.current, [purpose === "avatar" ? "avatar_media_id" : "banner_media_id"]: mediaId }); previewReady = true;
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
    <ProfileHeader userId={userId} name={name} university={university} group={group?.name} role={account.role} selection={loaded?.home ?? baseSelection} items={items} />
    <Card className="min-h-60 min-w-0 space-y-6">
      {experience}
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold">Моё пространство</h2>
        <Button variant="secondary" onClick={() => setCustomizing((value) => !value)} aria-expanded={customizing} aria-controls="profile-customize">{customizing ? "Закрыть настройку" : "Настроить профиль"}</Button></div>
      {loading && <p role="status" className="text-sm text-muted">Загружаем профиль…</p>}
      {loaded && <ProfileDisplays ids={loaded.home.display_item_ids ?? []} items={items} charts={loaded.publicProfile.charts} />}
    </Card>
    {customizing && <section id="profile-customize" aria-label="Настроить профиль" className="grid min-w-0 gap-6 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <Card className="min-w-0 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-xl font-semibold">Оформление</h2><Link href="/gamification?tab=shop" className="min-h-11 py-3 text-sm font-semibold underline">В магазин →</Link></div>
        {loaded?.shop.is_admin && <p className="text-sm text-muted">Администратору доступно всё оформление без покупки.</p>}
        {loaded && <>
          <ProfileHeader userId={userId} name={name} university={university} group={group?.name} role={account.role} selection={draft} items={items} />
          <p className="text-xs text-muted">Предпросмотр · {dirty ? "ещё не сохранено" : "совпадает с сохранённым"}</p>
          <fieldset disabled={busy || loading} className="min-w-0 space-y-6">
            <legend className="sr-only">Оформление профиля</legend>
            <div className="space-y-3">
              <Field htmlFor="profile-avatar-file" label="Фото профиля" hint="JPEG/PNG до 1024 × 1024. GIF до 512 × 512 и 100 кадров. До 5 МиБ.">
                <input ref={fileInput} id="profile-avatar-file" type="file" accept="image/jpeg,image/png,image/gif" className="block w-full min-w-0 max-w-full rounded-lg border border-border p-2 text-sm"
                  onChange={(event) => { const file = event.currentTarget.files?.[0]; if (file) void upload(file); }} />
              </Field>
              <p className="text-xs text-muted">Статичное фото бесплатно. {loaded.home.gif_allowed ? "GIF доступен." : "Для GIF нужно разрешение из магазина."}</p>
              <Button variant="secondary" disabled={!draft.avatar_media_id} onClick={() => void replaceDraft({ ...draftRef.current, avatar_media_id: null })}>Снять фото</Button>
            </div>
            <div className="space-y-3">
              <Field htmlFor="profile-banner-file" label="Свой баннер" hint="Статичный JPEG/PNG до 1024 × 1024, до 5 МиБ. Рекомендуем 1024 × 320.">
                <input id="profile-banner-file" type="file" accept="image/jpeg,image/png" disabled={!loaded.home.banner_allowed} className="block w-full min-w-0 max-w-full rounded-lg border border-border p-2 text-sm"
                  onChange={(event) => { const input=event.currentTarget, file=input.files?.[0]; if(file) void upload(file,"banner").finally(()=>{input.value="";}); }} />
              </Field>
              {!loaded.home.banner_allowed && <p className="text-xs text-muted">Для своего баннера нужно разрешение из магазина.</p>}
              <Button variant="secondary" disabled={!draft.banner_media_id} onClick={() => updateDraft({ ...draftRef.current, banner_media_id: null })}>Снять баннер</Button>
            </div>
            <fieldset className="space-y-3"><legend className="font-semibold">Рамка</legend><div className="grid gap-2 sm:grid-cols-2">
              {[{id:"",title:"Без рамки"},...owned.filter((item)=>item.kind==="avatar_frame")].map((item)=><label key={item.id} className="flex min-h-12 items-center gap-3 rounded-lg border border-border p-3 text-sm"><input type="radio" name="profile-frame" checked={draft.frame_item_id===(item.id||null)} onChange={()=>updateDraft({...draftRef.current,frame_item_id:item.id||null})}/>{item.title}</label>)}
            </div></fieldset>
            <fieldset className="space-y-3"><legend className="font-semibold">Доски и диаграммы · можно несколько</legend><div className="grid gap-2 sm:grid-cols-2">
              {owned.filter((item)=>item.kind==="profile_board"||item.kind==="profile_chart").map((item)=><label key={item.id} className="flex min-h-12 items-start gap-3 rounded-lg border border-border p-3 text-sm"><input type="checkbox" className="mt-1" checked={draft.display_item_ids?.includes(item.id)??false} onChange={(event)=>updateDraft({...draftRef.current,display_item_ids:event.target.checked?[...(draftRef.current.display_item_ids??[]),item.id]:(draftRef.current.display_item_ids??[]).filter((id)=>id!==item.id)})}/>{item.title}</label>)}
            </div>{!owned.some((item)=>item.kind==="profile_board"||item.kind==="profile_chart")&&<p className="text-sm text-muted">Купленные доски и диаграммы появятся здесь.</p>}</fieldset>
            <div className="flex flex-wrap gap-3"><Button disabled={!dirty||busy} onClick={()=>void apply()}>{busy?"Сохраняем…":"Применить оформление"}</Button>
              <Button variant="secondary" disabled={!dirty} onClick={()=>void replaceDraft(selectionOf(loaded.home))}>Отменить</Button>
              <Button variant="ghost" onClick={()=>void replaceDraft(baseSelection)}>Базовое оформление</Button></div>
          </fieldset>
        </>}
      </Card>
      <Card className="min-w-0 space-y-5 self-start"><h2 className="text-xl font-semibold">Личные данные</h2><p className="break-all text-sm text-muted">{account.user.email}</p>
        <SupabaseProfileForm account={account} catalog={catalog} onSaved={onProfileSaved}/><p className="text-sm text-muted">Изменение группы сохраняет прошлые предметы и оценки.</p></Card>
    </section>}
    {error&&<Card className="space-y-3"><p role="alert" className="text-sm">{error}</p><Button variant="secondary" disabled={busy} onClick={()=>void reload()}>Перечитать профиль</Button></Card>}
    {message&&<p role="status" className="text-sm">{message}</p>}
  </div>;
}

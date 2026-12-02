"use client";

import { useEffect, useRef, useState } from "react";
import { readProfileAvatarUrls, type ProfileAvatarUrls } from "@/lib/data/profile-cosmetics";

function Initials({ name }: { name: string }) {
  const initials = name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";
  return <span role="img" aria-label={`Инициалы: ${name}`} className="flex h-full w-full items-center justify-center rounded-full bg-zinc-100 text-3xl font-semibold text-zinc-900">{initials}</span>;
}

export function ProfileAvatar({ userId, mediaId, name, frameClassName = "", small = false, viewerUserId }: {
  userId: string; mediaId: string | null; name: string; frameClassName?: string; small?: boolean; viewerUserId?: string;
}) {
  return <div className="flex min-w-0 shrink-0 flex-col items-center gap-2">
    <div className={`${small ? "h-20 w-20" : "h-28 w-28"} shrink-0 rounded-full ${frameClassName}`}>
      {mediaId ? <ProfileMediaImage key={`${userId}:${mediaId}`} userId={userId} mediaId={mediaId} name={name} viewerUserId={viewerUserId} /> : <Initials name={name} />}
    </div>
  </div>;
}

export function ProfileMediaImage({ userId, mediaId, name, viewerUserId, banner = false }: { userId: string; mediaId: string; name: string; viewerUserId?: string; banner?: boolean }) {
  const [urls, setUrls] = useState<ProfileAvatarUrls | null>(null);
  const [broken, setBroken] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const autoRetried = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    let generation = 0;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const request = ++generation;
      clearTimeout(timer);
      let delay = 45_000;
      try {
        const signed = await readProfileAvatarUrls(viewerUserId ?? userId, mediaId, controller.signal, viewerUserId ? userId : undefined);
        if (!active || request !== generation) return;
        setUrls(signed); setBroken(false); setError(false);
        delay = Math.max(1_000, Math.min(45_000, Date.parse(signed.expires_at) - Date.now() - 10_000));
      } catch {
        if (active && request === generation) setError(true);
      } finally {
        if (active && request === generation) timer = setTimeout(() => void refresh(), delay);
      }
    }
    timer = setTimeout(() => void refresh(), 0);
    const visible = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", visible);
    return () => { active = false; generation++; clearTimeout(timer); controller.abort(); document.removeEventListener("visibilitychange", visible); };
  }, [userId, mediaId, viewerUserId, retry]);
  const imageError = () => {
    setBroken(true); setError(true);
    if (!autoRetried.current) { autoRetried.current = true; setRetry((value) => value + 1); }
  };
  return <div className={"relative h-full w-full " + (banner ? "" : "rounded-full")}>
    {urls && !broken ? <picture>
      {urls.poster_url && <source media="(prefers-reduced-motion: reduce)" srcSet={urls.poster_url} />}
      {/* Private, short-lived URLs must not go through the shared image optimizer. */}
      <img className={"h-full w-full object-cover " + (banner ? "" : "rounded-full")} src={urls.url} alt={`${banner ? "Баннер" : "Аватар"}: ${name}`} width={banner ? 1024 : 112} height={banner ? 320 : 112} onError={imageError} />
    </picture> : banner ? <div className="h-full w-full bg-zinc-100" /> : <Initials name={name} />}
    {error && <button type="button" onClick={() => { autoRetried.current = false; setRetry((value) => value + 1); }}
      className="absolute -bottom-2 left-1/2 min-h-11 w-max max-w-36 -translate-x-1/2 rounded-lg border border-zinc-400 bg-white px-2 text-xs text-zinc-900"
      aria-label={banner ? "Повторить загрузку баннера" : "Повторить загрузку аватара"}>{banner ? "Обновить баннер" : "Обновить фото"}</button>}
  </div>;
}

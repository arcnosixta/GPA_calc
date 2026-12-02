"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button, Card, buttonStyles } from "@/components/ui";
import { LevelProgress } from "@/components/gamification/level-progress";
import { readAccount } from "@/lib/data/profile";
import { profileCosmeticsError, readPublicProfile, type PublicProfile as ProfileData } from "@/lib/data/profile-cosmetics";
import { ProfileHeader } from "./profile-header";
import { ProfileDisplays } from "./profile-displays";

export function PublicProfile({ userId }: { userId: string }) {
  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [viewerId, setViewerId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      setProfile(null); setError("");
      try {
        const [data, account] = await Promise.all([readPublicProfile(userId, abort.signal), readAccount(abort.signal)]);
        if (!account) throw new Error("PROFILE_AUTH_REQUIRED");
        if (!abort.signal.aborted) { setProfile(data); setViewerId(account.user.id); }
      } catch (cause) { if (!abort.signal.aborted) setError(profileCosmeticsError(cause)); }
    }
    const timer=setTimeout(()=>void load(),0);
    return ()=>{clearTimeout(timer);abort.abort();};
  },[userId,attempt]);
  return <div className="min-w-0 space-y-6">
    <Link href="/gamification?tab=rankings" className={buttonStyles("secondary")}>К недельным рейтингам</Link>
    {error ? <Card className="space-y-4"><p role="alert">{error}</p><Button variant="secondary" onClick={()=>setAttempt((value)=>value+1)}>Проверить доступ снова</Button></Card>
      : !profile || !viewerId ? <p role="status">Загружаем профиль…</p> : <>
        <ProfileHeader userId={userId} viewerUserId={viewerId} name={profile.display_name} university={profile.university_name} group={profile.group_name}
          role={profile.role} selection={profile.customization} items={profile.items}/>
        <Card className="min-h-60 min-w-0 space-y-6"><LevelProgress totalXp={profile.total_xp}/>
          <ProfileDisplays ids={profile.customization.display_item_ids??[]} items={profile.items} charts={profile.charts}/>
        </Card>
        <p className="text-xs leading-5 text-muted">Показаны только общие сведения и выбранное участником оформление. Профиль доступен, пока участник согласен публиковать недельный рейтинг.</p>
      </>}
  </div>;
}

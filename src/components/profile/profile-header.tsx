import { ProfileAvatar, ProfileMediaImage } from "./profile-avatar";
import { getCosmeticAsset } from "@/lib/cosmetics";
import type { ProfileSelection } from "@/lib/data/profile-cosmetics";

type Item = { id: string; asset_key: string };
export function ProfileHeader({ userId, viewerUserId, name, university, group, role, selection, items }: {
  userId: string; viewerUserId?: string; name: string; university?: string | null; group?: string | null;
  role: "student" | "moderator" | "admin"; selection: ProfileSelection; items: Item[];
}) {
  const frame = items.find((item) => item.id === selection.frame_item_id);
  return <section aria-label="Профиль участника" className="min-w-0 overflow-hidden rounded-2xl border border-border bg-surface">
    <div className="h-40 bg-zinc-100 sm:h-52">
      {selection.banner_media_id && <ProfileMediaImage key={selection.banner_media_id} userId={userId} viewerUserId={viewerUserId}
        mediaId={selection.banner_media_id} name={name} banner />}
    </div>
    <div className="relative flex min-w-0 flex-wrap items-end gap-5 px-5 pb-6 sm:px-8">
      <div className="-mt-12 rounded-full bg-surface p-1"><ProfileAvatar userId={userId} viewerUserId={viewerUserId} mediaId={selection.avatar_media_id}
        name={name} frameClassName={frame ? getCosmeticAsset(frame.asset_key)?.frameClassName : undefined} /></div>
      <div className="min-w-0 pt-4"><h1 className="break-words text-2xl font-semibold sm:text-3xl">{name || "Профиль"}</h1>
        <p className="mt-2 break-words text-sm text-muted">{university ?? "Университет не указан"}{group ? " · " + group : ""}</p>
        <p className="mt-1 text-sm text-muted">{{ student: "Студент", moderator: "Модератор", admin: "Администратор" }[role]}</p>
      </div>
    </div>
  </section>;
}

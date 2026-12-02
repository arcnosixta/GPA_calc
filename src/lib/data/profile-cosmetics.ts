import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { dataErrorMessage, invalid, SessionExpiredError } from "./errors";

export type ProfileMedia = {
  id: string;
  purpose?: "avatar" | "banner";
  original_path: string;
  poster_path: string | null;
  format: "jpeg" | "png" | "gif";
  animated: boolean;
  width: number;
  height: number;
  frame_count: number;
};
export type ProfileSelection = {
  avatar_media_id: string | null;
  frame_item_id: string | null;
  board_item_id: string | null;
  banner_media_id?: string | null;
  display_item_ids?: string[];
};
export type ProfileCustomization = ProfileSelection & {
  user_id: string;
  updated_at: string | null;
  media: ProfileMedia[];
  gif_allowed: boolean;
  banner_allowed?: boolean;
};
export type ProfileAvatarUrls = {
  media_id: string;
  url: string;
  poster_url: string | null;
  expires_at: string;
};

// Local RPC boundary until the shared generated database types are regenerated.
// The response is still checked at runtime before it can enter profile state.
type RpcResult = { data: unknown; error: unknown };
type ProfileRequest = PromiseLike<RpcResult> & {
  abortSignal(signal: AbortSignal): ProfileRequest;
  setHeader(name: string, value: string): ProfileRequest;
};
type ProfileRpcClient = {
  rpc(name: "profile_customization_home" | "profile_customization_set_v2" | "public_profile_read", args?: Record<string, string | null | string[]>): ProfileRequest;
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const nullableText = (value: unknown) => value === null || typeof value === "string";
const positiveInteger = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;
const isTimestamp = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
function isMedia(value: unknown): value is ProfileMedia {
  return isRecord(value) && typeof value.id === "string" && uuid.test(value.id) &&
    typeof value.original_path === "string" && nullableText(value.poster_path) &&
    (value.purpose === undefined || value.purpose === "avatar" || value.purpose === "banner") &&
    ["jpeg", "png", "gif"].includes(String(value.format)) && typeof value.animated === "boolean" &&
    positiveInteger(value.width) && positiveInteger(value.height) && positiveInteger(value.frame_count) &&
    (value.format !== "gif" || typeof value.poster_path === "string");
}
export function parseProfileCustomization(value: unknown, userId: string): ProfileCustomization {
  if (!isRecord(value) || value.user_id !== userId) throw new SessionExpiredError();
  if (!nullableText(value.avatar_media_id) || !nullableText(value.frame_item_id) || !nullableText(value.board_item_id) ||
    !(value.updated_at === null || isTimestamp(value.updated_at)) || !Array.isArray(value.media) ||
    !value.media.every(isMedia) || typeof value.gif_allowed !== "boolean" ||
    (value.banner_media_id !== undefined && !nullableText(value.banner_media_id)) ||
    (value.banner_allowed !== undefined && typeof value.banner_allowed !== "boolean") ||
    (value.display_item_ids !== undefined && (!Array.isArray(value.display_item_ids) || value.display_item_ids.length > 8 || !value.display_item_ids.every((id) => typeof id === "string") || new Set(value.display_item_ids).size !== value.display_item_ids.length))) throw new Error("Unexpected profile response");
  if (value.avatar_media_id !== null && !uuid.test(value.avatar_media_id as string)) throw new Error("Invalid avatar identifier");
  if (value.banner_media_id !== undefined && value.banner_media_id !== null && !uuid.test(String(value.banner_media_id))) throw new Error("Invalid banner identifier");
  return value as ProfileCustomization;
}

async function checkUser(userId: string) {
  const client = createBrowserSupabaseClient();
  const session = await client.auth.getSession();
  if (session.error) throw session.error;
  const token = session.data.session?.access_token;
  if (!token) throw new SessionExpiredError();
  const verified = await client.auth.getUser(token);
  if (verified.error) throw verified.error;
  if (verified.data.user?.id !== userId) throw new SessionExpiredError();
  return token;
}
export async function readProfileCustomization(userId: string, signal?: AbortSignal) {
  const token = await checkUser(userId);
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const client = createBrowserSupabaseClient() as unknown as ProfileRpcClient;
  let request = client.rpc("profile_customization_home").setHeader("Authorization", `Bearer ${token}`);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  return parseProfileCustomization(result.data, userId);
}
export async function saveProfileCustomization(userId: string, selection: ProfileSelection, signal?: AbortSignal) {
  const token = await checkUser(userId);
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const client = createBrowserSupabaseClient() as unknown as ProfileRpcClient;
  let request = client.rpc("profile_customization_set_v2", {
    p_avatar_media_id: selection.avatar_media_id,
    p_frame_item_id: selection.frame_item_id,
    p_banner_media_id: selection.banner_media_id ?? null,
    p_display_item_ids: selection.display_item_ids ?? (selection.board_item_id ? [selection.board_item_id] : []),
  }).setHeader("Authorization", `Bearer ${token}`);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  parseProfileCustomization(result.data, userId);
  // Confirm through a fresh read. A failed read never replaces the last confirmed UI.
  return readProfileCustomization(userId, signal);
}

async function avatarRequest(userId: string, suffix: string, init: RequestInit, signal?: AbortSignal) {
  await checkUser(userId);
  const response = await fetch(`/api/profile/avatar${suffix}`, {
    ...init, signal, cache: "no-store", credentials: "same-origin",
    headers: { ...init.headers, "X-Profile-User": userId },
  });
  if (response.status === 401) throw new SessionExpiredError();
  // The hosting layer can reject a body before the JSON route handler runs.
  if (response.status === 413) invalid("Сервер не принял файл такого размера. Попробуйте изображение меньшего размера или повторите позже. Прежний аватар сохранён.");
  const value: unknown = await response.json();
  if (!response.ok) {
    const message = isRecord(value) && typeof value.error === "string" ? value.error : "PROFILE_UPLOAD_FAILED";
    invalid(message);
  }
  await checkUser(userId);
  return value;
}
export async function uploadProfileAvatar(userId: string, file: File, signal?: AbortSignal, purpose: "avatar" | "banner" = "avatar") {
  if (file.size === 0 || file.size > 5 * 1024 * 1024) invalid("Выберите непустое изображение размером до 5 МиБ.");
  const value = await avatarRequest(userId, purpose === "banner" ? "?purpose=banner" : "", { method: "POST", body: file, headers: { "Content-Type": file.type || "application/octet-stream" } }, signal);
  if (!isRecord(value) || typeof value.media_id !== "string" || !uuid.test(value.media_id)) throw new Error("Unexpected upload response");
  return value.media_id;
}
export async function discardProfileAvatar(userId: string, mediaId: string, signal?: AbortSignal) {
  if (!uuid.test(mediaId)) invalid("Некорректный идентификатор аватара.");
  await avatarRequest(userId, `?mediaId=${encodeURIComponent(mediaId)}`, { method: "DELETE" }, signal);
}
export async function readProfileAvatarUrls(userId: string, mediaId: string, signal?: AbortSignal, targetUserId?: string): Promise<ProfileAvatarUrls> {
  if (!uuid.test(mediaId)) invalid("Некорректный идентификатор аватара.");
  const value = await avatarRequest(userId, `?mediaId=${encodeURIComponent(mediaId)}${targetUserId ? "&targetUserId=" + encodeURIComponent(targetUserId) : ""}`, { method: "GET" }, signal);
  if (!isRecord(value) || value.media_id !== mediaId || typeof value.url !== "string" ||
    !nullableText(value.poster_url) || !isTimestamp(value.expires_at)) throw new Error("Unexpected avatar response");
  return value as ProfileAvatarUrls;
}
export function profileCosmeticsError(error: unknown) {
  const message = isRecord(error) && typeof error.message === "string" ? error.message : error instanceof Error ? error.message : "";
  const translations: Record<string, string> = {
    PROFILE_AUTH_REQUIRED: "Сеанс истёк. Войдите снова.",
    PROFILE_ACCOUNT_CHANGED: "Аккаунт изменился. Откройте профиль заново.",
    PROFILE_FRAME_NOT_OWNED: "Эта рамка ещё не куплена. Выберите её в магазине.",
    PROFILE_BOARD_NOT_OWNED: "Эта доска ещё не куплена. Выберите её в магазине.",
    PROFILE_MEDIA_NOT_OWNED: "Аватар недоступен для этого аккаунта. Загрузите его заново.",
    PROFILE_NOT_PUBLIC: "Профиль закрыт или участник отключил публикацию рейтинга.",
    PROFILE_BANNER_PERMISSION_REQUIRED: "Для своего баннера купите разрешение в магазине.",
    PROFILE_GIF_PERMISSION_REQUIRED: "Для GIF-аватара сначала купите постоянное разрешение в магазине.",
    PROFILE_MEDIA_INVALID: "Изображение не прошло проверку. Используйте JPEG/PNG до 1024 × 1024 или GIF до 512 × 512 и 100 кадров.",
    PROFILE_MEDIA_IN_USE: "Этот аватар уже применён. Его нельзя удалить как временный файл.",
    PROFILE_UPLOAD_UNAVAILABLE: "Загрузка аватаров временно недоступна. Сохранённое оформление не изменилось.",
  };
  return Object.entries(translations).find(([code]) => message.includes(code))?.[1] ?? dataErrorMessage(error);
}


export type PublicProfile = {
  user_id: string; display_name: string; group_name: string | null; university_name: string | null;
  role: "student" | "moderator" | "admin"; total_xp: number;
  customization: ProfileSelection; items: { id: string; kind: string; asset_key: string; title: string }[];
  charts: { academic_year: string; term: 1 | 2; weeks: { week: number; gpa: number; credits: number }[] };
};
export async function readPublicProfile(targetUserId: string, signal?: AbortSignal): Promise<PublicProfile> {
  if (!uuid.test(targetUserId)) invalid("Некорректный профиль.");
  const client = createBrowserSupabaseClient();
  const verified = await client.auth.getUser();
  if (verified.error || !verified.data.user) throw new SessionExpiredError();
  const token = await checkUser(verified.data.user.id);
  let request = (client as unknown as ProfileRpcClient).rpc("public_profile_read", { p_user_id: targetUserId }).setHeader("Authorization", `Bearer ${token}`);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  signal?.throwIfAborted();
  const value = result.data;
  if (!isRecord(value) || value.user_id !== targetUserId || typeof value.display_name !== "string" ||
    !nullableText(value.group_name) || !nullableText(value.university_name) || !["student", "moderator", "admin"].includes(String(value.role)) ||
    typeof value.total_xp !== "number" || !Number.isSafeInteger(value.total_xp) || value.total_xp < 0 ||
    !isRecord(value.customization) || !nullableText(value.customization.avatar_media_id) || !nullableText(value.customization.frame_item_id) ||
    !nullableText(value.customization.banner_media_id) || !Array.isArray(value.customization.display_item_ids) ||
    !value.customization.display_item_ids.every((id) => typeof id === "string") || !Array.isArray(value.items) ||
    !value.items.every((item) => isRecord(item) && ["id", "kind", "asset_key", "title"].every((key) => typeof item[key] === "string")) ||
    !isRecord(value.charts) || typeof value.charts.academic_year !== "string" || (value.charts.term !== 1 && value.charts.term !== 2) ||
    !Array.isArray(value.charts.weeks) || !value.charts.weeks.every((row) => isRecord(row) && typeof row.week === "number" && Number.isInteger(row.week) && row.week >= 1 && row.week <= 16 &&
      typeof row.gpa === "number" && Number.isFinite(row.gpa) && row.gpa >= 0 && row.gpa <= 4 && positiveInteger(row.credits))) throw new Error("Unexpected public profile");
  await checkUser(verified.data.user.id);
  return value as PublicProfile;
}

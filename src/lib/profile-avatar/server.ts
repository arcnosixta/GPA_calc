import "server-only";

import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { getSupabaseConfig } from "@/lib/supabase/config";
import { AvatarError } from "./errors";
import type { AvatarHome, AvatarServices, AvatarPaths } from "./handler";

const BUCKET = "profile-avatars";
type RpcClient = { rpc(name: string, args?: Record<string, string | number | boolean | null>): PromiseLike<{ data: unknown; error: unknown }> };
function checkedError(error: unknown, userRequest = false): never {
  const value = error as { message?: string; code?: string; status?: number } | null;
  if (value?.message === "PROFILE_AUTH_REQUIRED" || (userRequest && (value?.status === 401 || ["PGRST301", "PGRST303"].includes(value?.code ?? "")))) {
    throw new AvatarError(401, "PROFILE_AUTH_REQUIRED");
  }
  if (value?.message === "PROFILE_GIF_PERMISSION_REQUIRED" || value?.message === "PROFILE_MEDIA_IN_USE") {
    throw new AvatarError(403, value.message);
  }
  throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function parsePaths(value: unknown): AvatarPaths {
  if (!record(value) || typeof value.original_path !== "string" || !(value.poster_path === null || typeof value.poster_path === "string")) {
    throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
  }
  return { original_path: value.original_path, poster_path: value.poster_path };
}

export function createAvatarServices(): AvatarServices {
  // Both clients are request-scoped. The privileged client never receives or
  // persists a browser session, and its key never crosses the server boundary.
  let session: ReturnType<typeof createServerSupabaseClient> | undefined;
  const userClient = () => session ??= createServerSupabaseClient();
  let privileged: ReturnType<typeof createClient> | undefined;
  function admin() {
    if (!privileged) {
      const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!secret) throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
      privileged = createClient(getSupabaseConfig().url, secret, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
    }
    return privileged;
  }
  return {
    async authenticate() {
      const { data, error } = await (await userClient()).auth.getUser();
      if (error) {
        if (error.status === 401 || error.status === 403 || error.name === "AuthSessionMissingError") return null;
        checkedError(error);
      }
      return data.user?.id ?? null;
    },
    async home() {
      const { data, error } = await ((await userClient()) as unknown as RpcClient).rpc("profile_customization_home");
      if (error) checkedError(error, true);
      if (!record(data) || typeof data.user_id !== "string" || typeof data.gif_allowed !== "boolean" || !Array.isArray(data.media)) {
        throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
      }
      const media = data.media.map((item) => {
        if (!record(item) || typeof item.id !== "string" || !["jpeg", "png", "gif"].includes(String(item.format))) {
          throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
        }
        return { ...parsePaths(item), id: item.id, format: item.format as "jpeg" | "png" | "gif" };
      });
      return { user_id: data.user_id, gif_allowed: data.gif_allowed, media } satisfies AvatarHome;
    },
    async upload(path, bytes, contentType) {
      const { error } = await admin().storage.from(BUCKET).upload(path, bytes, { contentType, upsert: false, cacheControl: "0" });
      if (error) checkedError(error);
    },
    async register(userId, mediaId, paths, image) {
      const { error } = await (admin() as unknown as RpcClient).rpc("profile_media_register", {
        p_user_id: userId, p_media_id: mediaId, p_original_path: paths.original_path, p_poster_path: paths.poster_path,
        p_format: image.format, p_animated: image.animated, p_width: image.width, p_height: image.height,
        p_frame_count: image.frameCount, p_byte_size: image.bytes.length,
      });
      if (error) checkedError(error);
    },
    async discard(userId, mediaId) {
      const { data, error } = await (admin() as unknown as RpcClient).rpc("profile_media_discard", { p_user_id: userId, p_media_id: mediaId });
      if (error) checkedError(error);
      return data === null ? null : parsePaths(data);
    },
    async remove(paths) {
      const { error } = await admin().storage.from(BUCKET).remove(paths);
      if (error) checkedError(error);
    },
    async sign(path, expiresIn) {
      const { data, error } = await admin().storage.from(BUCKET).createSignedUrl(path, expiresIn);
      if (error) checkedError(error);
      if (!data?.signedUrl) throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
      return data.signedUrl;
    },
  };
}

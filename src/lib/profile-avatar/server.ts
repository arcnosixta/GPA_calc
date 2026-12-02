import "server-only";

import { createClient } from "@supabase/supabase-js";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { getSupabaseConfig } from "@/lib/supabase/config";
import { createGatewayAvatarServices } from "./gateway";
import { AvatarError } from "./errors";
import type { AvatarHome, AvatarServices, AvatarPaths } from "./handler";

const BUCKET = "profile-avatars";
type RpcClient = { rpc(name: string, args?: Record<string, string | number | boolean | null>): PromiseLike<{ data: unknown; error: unknown }> };
function checkedError(error: unknown, userRequest = false): never {
  const value = error as { message?: string; code?: string; status?: number } | null;
  if (value?.message === "PROFILE_AUTH_REQUIRED" || (userRequest && (value?.status === 401 || ["PGRST301", "PGRST303"].includes(value?.code ?? "")))) {
    throw new AvatarError(401, "PROFILE_AUTH_REQUIRED");
  }
  if (value?.message === "PROFILE_GIF_PERMISSION_REQUIRED" || value?.message === "PROFILE_MEDIA_IN_USE" || value?.message === "PROFILE_BANNER_PERMISSION_REQUIRED") {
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
      const secret = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!secret) throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
      privileged = createClient(getSupabaseConfig().url, secret, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      });
    }
    return privileged;
  }
  const useGateway = !process.env.SUPABASE_SECRET_KEY && !process.env.SUPABASE_SERVICE_ROLE_KEY;
  let pendingGateway: Promise<AvatarServices> | undefined;
  const gateway = () => pendingGateway ??= (async () => {
    const client = await userClient();
    const [{ data: verified, error }, { data: session }] = await Promise.all([client.auth.getUser(), client.auth.getSession()]);
    const secret = process.env.PROFILE_MEDIA_GATEWAY_SECRET;
    if (error || !verified.user || !session.session || !secret) throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
    const config = getSupabaseConfig();
    return createGatewayAvatarServices({ supabaseUrl: config.url, anonKey: config.publishableKey,
      accessToken: session.session.access_token, gatewaySecret: secret, actorId: verified.user.id });
  })();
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
      if (useGateway) return (await gateway()).home();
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
      return { user_id: data.user_id, gif_allowed: data.gif_allowed, banner_allowed: data.banner_allowed === true, media } satisfies AvatarHome;
    },
    async upload(path, bytes, contentType) {
      if (useGateway) return (await gateway()).upload(path, bytes, contentType);
      const { error } = await admin().storage.from(BUCKET).upload(path, bytes, { contentType, upsert: false, cacheControl: "0" });
      if (error) checkedError(error);
    },
    async register(userId, mediaId, paths, image, purpose = "avatar") {
      if (useGateway) return (await gateway()).register(userId, mediaId, paths, image, purpose);
      const { error } = await (admin() as unknown as RpcClient).rpc("profile_media_register_v2", {
        p_user_id: userId, p_media_id: mediaId, p_original_path: paths.original_path, p_poster_path: paths.poster_path,
        p_format: image.format, p_animated: image.animated, p_width: image.width, p_height: image.height,
        p_frame_count: image.frameCount, p_byte_size: image.bytes.length, p_purpose: purpose,
      });
      if (error) checkedError(error);
    },
    async discard(userId, mediaId) {
      if (useGateway) return (await gateway()).discard(userId, mediaId);
      const { data, error } = await (admin() as unknown as RpcClient).rpc("profile_media_discard", { p_user_id: userId, p_media_id: mediaId });
      if (error) checkedError(error);
      return data === null ? null : parsePaths(data);
    },
    async remove(paths) {
      if (useGateway) return (await gateway()).remove(paths);
      const { error } = await admin().storage.from(BUCKET).remove(paths);
      if (error) checkedError(error);
    },
    async publicMedia(targetUserId, mediaId) {
      if (useGateway) { const service = await gateway(); if (!service.publicMedia) throw new AvatarError(403, "PROFILE_NOT_PUBLIC"); return service.publicMedia(targetUserId, mediaId); }
      const { data, error } = await ((await userClient()) as unknown as RpcClient).rpc("public_profile_media", { p_user_id: targetUserId, p_media_id: mediaId });
      if (error) throw new AvatarError(403, "PROFILE_NOT_PUBLIC");
      if (!record(data) || data.id !== mediaId || !["jpeg", "png", "gif"].includes(String(data.format))) throw new AvatarError(403, "PROFILE_NOT_PUBLIC");
      return { ...parsePaths(data), id: mediaId, format: data.format as "jpeg" | "png" | "gif" };
    },
    async sign(path, expiresIn) {
      if (useGateway) return (await gateway()).sign(path, expiresIn);
      const { data, error } = await admin().storage.from(BUCKET).createSignedUrl(path, expiresIn);
      if (error) checkedError(error);
      if (!data?.signedUrl) throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
      return data.signedUrl;
    },
  };
}

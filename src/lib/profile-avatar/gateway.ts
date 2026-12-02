import "server-only";
import { AvatarError } from "./errors";
import type { AvatarHome, AvatarMedia, AvatarPaths, AvatarServices } from "./handler";

export type MediaGatewayOptions = {
  supabaseUrl: string; anonKey: string; accessToken: string; gatewaySecret: string; actorId: string;
};
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const unavailable = () => new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
function paths(value: unknown): AvatarPaths {
  if (!record(value) || typeof value.original_path !== "string" || !(value.poster_path === null || typeof value.poster_path === "string")) throw unavailable();
  return { original_path: value.original_path, poster_path: value.poster_path };
}
function media(value: unknown): AvatarMedia {
  if (!record(value) || typeof value.id !== "string" || !["jpeg", "png", "gif"].includes(String(value.format)) ||
      !(value.purpose === undefined || value.purpose === "avatar" || value.purpose === "banner")) throw unavailable();
  return { ...paths(value), id: value.id, format: value.format as AvatarMedia["format"], purpose: value.purpose };
}

export function createGatewayAvatarServices(options: MediaGatewayOptions): AvatarServices {
  // Capabilities never leave this server request. They authorize cleanup of
  // specific uploads/claims, rather than accepting arbitrary object paths.
  const cleanup = new Map<string, string>();
  async function call(action: string, input: Record<string, unknown> = {}): Promise<unknown> {
    if (!options.gatewaySecret || options.gatewaySecret.length < 32 || !options.accessToken || !options.actorId) throw unavailable();
    let response: Response;
    try {
      response = await fetch(new URL("/functions/v1/profile-media", options.supabaseUrl), {
        method: "POST", cache: "no-store", headers: {
          "Content-Type": "application/json", apikey: options.anonKey,
          Authorization: `Bearer ${options.accessToken}`, "X-Profile-Media-Secret": options.gatewaySecret,
        }, body: JSON.stringify({ action, ...input }), signal: AbortSignal.timeout(30_000),
      });
    } catch { throw unavailable(); }
    let value: unknown;
    try { value = await response.json(); } catch { throw unavailable(); }
    if (!response.ok) {
      const allowed = ["PROFILE_AUTH_REQUIRED", "PROFILE_GIF_PERMISSION_REQUIRED", "PROFILE_BANNER_PERMISSION_REQUIRED", "PROFILE_MEDIA_IN_USE", "PROFILE_NOT_PUBLIC", "PROFILE_MEDIA_INVALID"];
      const code = record(value) && typeof value.error === "string" && allowed.includes(value.error) ? value.error : "PROFILE_UPLOAD_UNAVAILABLE";
      throw new AvatarError([400, 401, 403, 404, 413].includes(response.status) ? response.status : 503, code);
    }
    return value;
  }
  function remember(value: unknown) {
    if (!record(value) || !Array.isArray(value.cleanup)) throw unavailable();
    for (const claim of value.cleanup) {
      if (!record(claim) || typeof claim.path !== "string" || typeof claim.token !== "string") throw unavailable();
      cleanup.set(claim.path, claim.token);
    }
  }
  return {
    async authenticate() { return options.actorId; },
    async home() {
      const value = await call("home");
      if (!record(value) || value.user_id !== options.actorId || typeof value.gif_allowed !== "boolean" || !Array.isArray(value.media)) throw unavailable();
      return { user_id: value.user_id, gif_allowed: value.gif_allowed, banner_allowed: value.banner_allowed === true,
        media: value.media.map(media) } satisfies AvatarHome;
    },
    async publicMedia(targetUserId, mediaId) { return media(await call("public_media", { target_user_id: targetUserId, media_id: mediaId })); },
    async upload(path, bytes, contentType) {
      remember(await call("upload", { path, bytes_base64: bytes.toString("base64"), content_type: contentType }));
    },
    async register(userId, mediaId, imagePaths, image, purpose = "avatar") {
      if (userId !== options.actorId) throw new AvatarError(401, "PROFILE_ACCOUNT_CHANGED");
      await call("register", { media_id: mediaId, paths: imagePaths, purpose, image: {
        format: image.format, animated: image.animated, width: image.width, height: image.height,
        frame_count: image.frameCount, byte_size: image.bytes.length,
      } });
    },
    async discard(userId, mediaId) {
      if (userId !== options.actorId) throw new AvatarError(401, "PROFILE_ACCOUNT_CHANGED");
      const value = await call("discard", { media_id: mediaId });
      if (value === null) return null;
      remember(value); return paths(value);
    },
    async remove(imagePaths) {
      const claims = imagePaths.map((path) => {
        const token = cleanup.get(path);
        if (!token) throw new AvatarError(403, "PROFILE_MEDIA_INVALID");
        return { path, token };
      });
      await call("remove", { cleanup: claims });
      for (const path of imagePaths) cleanup.delete(path);
    },
    async sign(path) {
      const value = await call("sign", { path });
      if (!record(value) || typeof value.url !== "string" || !value.url.startsWith(options.supabaseUrl.replace(/\/$/, "") + "/storage/v1/")) throw unavailable();
      return value.url;
    },
  };
}

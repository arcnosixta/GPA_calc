import { randomUUID } from "node:crypto";
import { AvatarError } from "./errors";
import { readAvatarBody, validateAvatar, type VerifiedAvatar } from "./validation";

export type AvatarMedia = {
  id: string; original_path: string; poster_path: string | null;
  format: "jpeg" | "png" | "gif";
};
export type AvatarHome = { user_id: string; gif_allowed: boolean; media: AvatarMedia[] };
export type AvatarPaths = { original_path: string; poster_path: string | null };
export type AvatarServices = {
  authenticate(): Promise<string | null>;
  home(): Promise<AvatarHome>;
  upload(path: string, bytes: Buffer, contentType: string): Promise<void>;
  register(userId: string, mediaId: string, paths: AvatarPaths, image: VerifiedAvatar): Promise<void>;
  discard(userId: string, mediaId: string): Promise<AvatarPaths | null>;
  remove(paths: string[]): Promise<void>;
  sign(path: string, expiresIn: number): Promise<string>;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEADERS = { "Cache-Control": "private, no-store, max-age=0", "Vary": "Cookie, X-Profile-User", "X-Content-Type-Options": "nosniff" };
const pathsArray = (paths: AvatarPaths) => [paths.original_path, ...(paths.poster_path ? [paths.poster_path] : [])];

function mediaId(request: Request) {
  const value = new URL(request.url).searchParams.get("mediaId");
  if (!value || !UUID.test(value)) throw new AvatarError(400, "PROFILE_MEDIA_INVALID");
  return value;
}
function checkOrigin(request: Request) {
  const requestUrl = new URL(request.url);
  // NextURL normalizes loopback IPs to localhost. Use the original HTTP Host
  // authority, which browser scripts cannot override, instead of that alias.
  // Never trust arbitrary X-Forwarded-Host values supplied by a client.
  const host = request.headers.get("host") ?? requestUrl.host;
  let expectedOrigin: string | null = null;
  try {
    const target = new URL(`${requestUrl.protocol}//${host}`);
    if (target.host.toLowerCase() === host.toLowerCase() && !target.username && !target.password && target.pathname === "/" && !target.search && !target.hash) {
      expectedOrigin = target.origin;
    }
  } catch { /* A malformed Host is not an allowed origin. */ }
  if (!expectedOrigin || request.headers.get("origin") !== expectedOrigin || request.headers.get("sec-fetch-site") === "cross-site") {
    throw new AvatarError(403, "Запрос должен быть отправлен со страницы вашего профиля.");
  }
}
function checkPaths(paths: AvatarPaths, userId: string, id: string) {
  const directory = `${userId}/${id}/`;
  if (!["jpg", "png", "gif"].some((extension) => paths.original_path === `${directory}original.${extension}`) ||
      (paths.poster_path !== null && paths.poster_path !== `${directory}poster.png`)) {
    throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
  }
}

export async function handleAvatarRequest(request: Request, services: AvatarServices): Promise<Response> {
  try {
    if (!["GET", "POST", "DELETE"].includes(request.method)) return Response.json({ error: "Метод не поддерживается." }, { status: 405, headers: { ...HEADERS, Allow: "GET, POST, DELETE" } });
    if (request.method !== "GET") checkOrigin(request);
    const userId = await services.authenticate();
    if (!userId) throw new AvatarError(401, "PROFILE_AUTH_REQUIRED");
    // Bind the request to the account visible when the UI started the action.
    if (request.headers.get("x-profile-user") !== userId) throw new AvatarError(401, "PROFILE_ACCOUNT_CHANGED");

    if (request.method === "DELETE") {
      const id = mediaId(request);
      const paths = await services.discard(userId, id);
      if (paths) {
        checkPaths(paths, userId, id);
        await services.remove(pathsArray(paths));
      }
      return Response.json({ deleted: paths !== null }, { headers: HEADERS });
    }
    const home = await services.home();
    if (home.user_id !== userId) throw new AvatarError(401, "PROFILE_ACCOUNT_CHANGED");
    if (request.method === "GET") {
      const id = mediaId(request);
      const media = home.media.find((item) => item.id === id);
      if (!media) throw new AvatarError(404, "PROFILE_MEDIA_NOT_OWNED");
      if (media.format === "gif" && !home.gif_allowed) throw new AvatarError(403, "PROFILE_GIF_PERMISSION_REQUIRED");
      checkPaths(media, userId, id);
      if (media.format === "gif" && !media.poster_path) throw new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
      const expiresIn = 60;
      const issuedAt = Date.now();
      const url = await services.sign(media.original_path, expiresIn);
      const posterUrl = media.poster_path ? await services.sign(media.poster_path, expiresIn) : null;
      return Response.json({ media_id: id, url, poster_url: posterUrl, expires_at: new Date(issuedAt + expiresIn * 1000).toISOString() }, { headers: HEADERS });
    }

    const image = await validateAvatar(await readAvatarBody(request), home.gif_allowed);
    const id = randomUUID();
    const directory = `${userId}/${id}/`;
    const paths: AvatarPaths = {
      original_path: `${directory}original.${image.format === "jpeg" ? "jpg" : image.format}`,
      poster_path: image.poster ? `${directory}poster.png` : null,
    };
    let registrationStarted = false;
    try {
      await services.upload(paths.original_path, image.bytes, `image/${image.format}`);
      if (image.poster && paths.poster_path) await services.upload(paths.poster_path, image.poster, "image/png");
      registrationStarted = true;
      await services.register(userId, id, paths, image);
    } catch (error) {
      try {
        if (registrationStarted) {
          // A network error can hide a committed registration. Let PostgreSQL
          // prove that this media has never been selected before deleting it.
          const disposable = await services.discard(userId, id);
          if (disposable) {
            checkPaths(disposable, userId, id);
            await services.remove(pathsArray(disposable));
          }
        } else {
          // No database registration was attempted: these random objects cannot
          // be selected by any profile, even after an ambiguous upload timeout.
          await services.remove(pathsArray(paths));
        }
      } catch { /* Preserve possibly committed media; never delete an active avatar. */ }
      throw error;
    }
    return Response.json({ media_id: id }, { status: 201, headers: HEADERS });
  } catch (error) {
    const safe = error instanceof AvatarError ? error : new AvatarError(503, "PROFILE_UPLOAD_UNAVAILABLE");
    return Response.json({ error: safe.message }, { status: safe.status, headers: HEADERS });
  }
}

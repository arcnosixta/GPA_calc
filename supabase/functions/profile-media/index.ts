import { createClient } from "@supabase/supabase-js";

// Local runtime declaration also permits the repository's Node TypeScript check.
declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (request: Request) => Promise<Response>): void };
const BUCKET = "profile-avatars";
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_BODY = Math.ceil(MAX_BYTES / 3) * 4 + 65_536;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const UUID_RE = new RegExp(`^${UUID}$`, "i");
const PATH = new RegExp(`^(${UUID})/(${UUID})/(original\\.(jpg|png|gif)|poster\\.png)$`, "i");
const HEADERS = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
class MediaError extends Error { constructor(public status: number, message: string) { super(message); } }
const invalid = () => new MediaError(400, "PROFILE_MEDIA_INVALID");
const unavailable = () => new MediaError(503, "PROFILE_UPLOAD_UNAVAILABLE");
type Client = { rpc(name: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }> };

function parsePath(value: unknown, actor?: string) {
  if (typeof value !== "string") throw invalid();
  const match = PATH.exec(value);
  if (!match || (actor && match[1] !== actor)) throw invalid();
  return { path: value, userId: match[1], mediaId: match[2], file: match[3], extension: match[4] };
}
async function rpc(client: Client, name: string, args?: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await client.rpc(name, args);
  if (error) {
    const message = error.message;
    if (["PROFILE_GIF_PERMISSION_REQUIRED", "PROFILE_BANNER_PERMISSION_REQUIRED", "PROFILE_MEDIA_IN_USE", "PROFILE_NOT_PUBLIC"].includes(message)) throw new MediaError(403, message);
    if (message === "PROFILE_MEDIA_INVALID") throw invalid();
    throw unavailable();
  }
  return data;
}
async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BODY)) throw new MediaError(413, "PROFILE_MEDIA_INVALID");
  if (!request.body) throw invalid();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_BODY) { await reader.cancel(); throw new MediaError(413, "PROFILE_MEDIA_INVALID"); }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw invalid(); }
  if (!record(value)) throw invalid(); return value;
}
const base64Url = (value: string) => btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function fromBase64Url(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw invalid();
  const raw = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
}
async function cleanupKey(secret: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function cleanupGrant(actor: string, path: string, secret: string) {
  const payload = base64Url(JSON.stringify({ actor, path, expires: Math.floor(Date.now() / 1000) + 300 }));
  const signature = await crypto.subtle.sign("HMAC", await cleanupKey(secret), new TextEncoder().encode(payload));
  return { path, token: payload + "." + base64Url(String.fromCharCode(...new Uint8Array(signature))) };
}
async function checkCleanup(actor: string, claim: unknown, secret: string): Promise<string> {
  if (!record(claim) || typeof claim.token !== "string" || claim.token.length > 2048) throw invalid();
  const path = parsePath(claim.path, actor).path;
  const parts = claim.token.split("."); if (parts.length !== 2) throw invalid();
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0]))); } catch { throw invalid(); }
  if (!record(payload) || payload.actor !== actor || payload.path !== path || typeof payload.expires !== "number" ||
    payload.expires < Math.floor(Date.now() / 1000) || payload.expires > Math.floor(Date.now() / 1000) + 301) throw invalid();
  const valid = await crypto.subtle.verify("HMAC", await cleanupKey(secret), fromBase64Url(parts[1]).buffer as ArrayBuffer, new TextEncoder().encode(parts[0]));
  if (!valid) throw invalid(); return path;
}
async function ownHome(client: Client, actor: string) {
  const home = await rpc(client, "profile_customization_home");
  if (!record(home) || home.user_id !== actor || !Array.isArray(home.media)) throw unavailable();
  return home;
}
function decodedImage(value: unknown, type: unknown, parsed: ReturnType<typeof parsePath>) {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_BYTES / 3) * 4 || value.length % 4 !== 0 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) throw invalid();
  const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  if (!bytes.length || bytes.length > MAX_BYTES) throw invalid();
  const isPng = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
  const isJpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const isGif = ["GIF87a", "GIF89a"].includes(new TextDecoder().decode(bytes.slice(0, 6)));
  const expected = parsed.file === "poster.png" || parsed.extension === "png" ? "image/png" : parsed.extension === "jpg" ? "image/jpeg" : "image/gif";
  if (type !== expected || !(expected === "image/png" ? isPng : expected === "image/jpeg" ? isJpeg : isGif)) throw invalid();
  return { bytes, contentType: expected };
}

export async function handleMediaRequest(request: Request): Promise<Response> {
  try {
    if (request.method !== "POST") return Response.json({ error: "PROFILE_METHOD_NOT_ALLOWED" }, { status: 405, headers: HEADERS });
    const url = Deno.env.get("SUPABASE_URL"), serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    if (!url || !serviceKey || !anonKey) throw unavailable();
    const authorization = request.headers.get("authorization") ?? "";
    const secret = request.headers.get("x-profile-media-secret") ?? "";
    if (!/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(authorization) || secret.length < 32 || secret.length > 256) throw new MediaError(401, "PROFILE_AUTH_REQUIRED");
    const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
    const admin = createClient(url, serviceKey, options);
    const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const [verification, identity] = await Promise.all([
      admin.rpc("profile_media_gateway_verify", { p_digest: digest }),
      admin.auth.getUser(authorization.slice(7)),
    ]);
    if (verification.error || verification.data !== true || identity.error || !identity.data.user || identity.data.user.is_anonymous) throw new MediaError(401, "PROFILE_AUTH_REQUIRED");
    const actor = identity.data.user.id;
    const client = createClient(url, anonKey, { ...options, global: { headers: { Authorization: authorization } } });
    const body = await jsonBody(request);
    let result: unknown;
    if (body.action === "home") result = await ownHome(client, actor);
    else if (body.action === "public_media") {
      if (typeof body.target_user_id !== "string" || !UUID_RE.test(body.target_user_id) || typeof body.media_id !== "string" || !UUID_RE.test(body.media_id)) throw invalid();
      result = await rpc(client, "public_profile_media", { p_user_id: body.target_user_id, p_media_id: body.media_id });
    } else if (body.action === "upload") {
      const path = parsePath(body.path, actor);
      const image = decodedImage(body.bytes_base64, body.content_type, path);
      if (path.extension === "gif" && (await ownHome(client, actor)).gif_allowed !== true) throw new MediaError(403, "PROFILE_GIF_PERMISSION_REQUIRED");
      const { error } = await admin.storage.from(BUCKET).upload(path.path, image.bytes, { contentType: image.contentType, upsert: false, cacheControl: "0" });
      if (error) throw unavailable();
      result = { cleanup: [await cleanupGrant(actor, path.path, serviceKey)] };
    } else if (body.action === "register") {
      const image = body.image, paths = body.paths;
      if (!record(image) || !record(paths) || typeof body.media_id !== "string" || !UUID_RE.test(body.media_id) ||
          !["avatar", "banner"].includes(String(body.purpose)) || !["jpeg", "png", "gif"].includes(String(image.format))) throw invalid();
      const original = parsePath(paths.original_path, actor);
      const expectedExtension = image.format === "jpeg" ? "jpg" : image.format;
      if (original.mediaId !== body.media_id || original.file !== `original.${expectedExtension}`) throw invalid();
      if (paths.poster_path !== null) {
        const poster = parsePath(paths.poster_path, actor);
        if (poster.mediaId !== body.media_id || poster.file !== "poster.png") throw invalid();
      }
      const limit = image.format === "gif" ? 512 : 1024;
      for (const [key, maximum] of [["width", limit], ["height", limit], ["frame_count", image.format === "gif" ? 100 : 1], ["byte_size", MAX_BYTES]] as const) {
        if (typeof image[key] !== "number" || !Number.isInteger(image[key]) || image[key] < 1 || image[key] > maximum) throw invalid();
      }
      if (image.animated !== (Number(image.frame_count) > 1) || (image.format === "gif" ? paths.poster_path === null : paths.poster_path !== null)) throw invalid();
      const home = await ownHome(client, actor);
      if (image.format === "gif" && home.gif_allowed !== true) throw new MediaError(403, "PROFILE_GIF_PERMISSION_REQUIRED");
      if (body.purpose === "banner" && (home.banner_allowed !== true || image.format === "gif")) throw new MediaError(403, "PROFILE_BANNER_PERMISSION_REQUIRED");
      result = await rpc(admin, "profile_media_register_v2", {
        p_user_id: actor, p_media_id: body.media_id, p_original_path: original.path, p_poster_path: paths.poster_path,
        p_format: image.format, p_animated: image.animated, p_width: image.width, p_height: image.height,
        p_frame_count: image.frame_count, p_byte_size: image.byte_size, p_purpose: body.purpose,
      });
    } else if (body.action === "discard") {
      if (typeof body.media_id !== "string" || !UUID_RE.test(body.media_id)) throw invalid();
      const disposable = await rpc(admin, "profile_media_discard", { p_user_id: actor, p_media_id: body.media_id });
      if (disposable === null) result = null;
      else {
        if (!record(disposable)) throw unavailable();
        const original = parsePath(disposable.original_path, actor);
        const poster = disposable.poster_path === null ? null : parsePath(disposable.poster_path, actor);
        if (original.mediaId !== body.media_id || (poster && poster.mediaId !== body.media_id)) throw unavailable();
        result = { ...disposable, cleanup: await Promise.all([original.path, ...(poster ? [poster.path] : [])].map((path) => cleanupGrant(actor, path, serviceKey))) };
      }
    } else if (body.action === "remove") {
      if (!Array.isArray(body.cleanup) || body.cleanup.length < 1 || body.cleanup.length > 2) throw invalid();
      const paths = await Promise.all(body.cleanup.map((claim) => checkCleanup(actor, claim, serviceKey)));
      for (const path of paths) {
        if (await rpc(admin, "profile_media_gateway_can_remove", { p_user_id: actor, p_path: path }) !== true) throw new MediaError(403, "PROFILE_MEDIA_IN_USE");
      }
      const { error } = await admin.storage.from(BUCKET).remove(paths); if (error) throw unavailable();
      result = { removed: true };
    } else if (body.action === "sign") {
      const path = parsePath(body.path);
      let media: unknown;
      if (path.userId === actor) {
        const home = await ownHome(client, actor);
        media = (home.media as unknown[]).find((item) => record(item) && item.id === path.mediaId);
      } else media = await rpc(client, "public_profile_media", { p_user_id: path.userId, p_media_id: path.mediaId });
      if (!record(media) || ![media.original_path, media.poster_path].includes(path.path)) throw new MediaError(404, "PROFILE_NOT_PUBLIC");
      const { data, error } = await admin.storage.from(BUCKET).createSignedUrl(path.path, 300);
      if (error || !data?.signedUrl) throw unavailable(); result = { url: data.signedUrl };
    } else throw invalid();
    return Response.json(result, { headers: HEADERS });
  } catch (error) {
    const safe = error instanceof MediaError ? error : unavailable();
    return Response.json({ error: safe.message }, { status: safe.status, headers: HEADERS });
  }
}

Deno.serve(handleMediaRequest);

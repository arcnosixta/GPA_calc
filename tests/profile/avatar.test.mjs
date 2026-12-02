import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";
import sharp from "sharp";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const nativeRequire = createRequire(import.meta.url);
const modules = new Map();
function load(filename) {
  if (modules.has(filename)) return modules.get(filename).exports;
  const loaded = { exports: {} }; modules.set(filename, loaded);
  const code = ts.transpileModule(readFileSync(filename, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
  const require = (name) => name.startsWith(".") ? load(resolve(dirname(filename), name + ".ts")) : nativeRequire(name);
  new Script(`(function(require,module,exports){${code}\n})`, { filename }).runInThisContext()(require, loaded, loaded.exports);
  return loaded.exports;
}
const { validateAvatar, readAvatarBody, MAX_AVATAR_BYTES } = load(resolve(root, "src/lib/profile-avatar/validation.ts"));
const { handleAvatarRequest } = load(resolve(root, "src/lib/profile-avatar/handler.ts"));
const { AvatarError } = load(resolve(root, "src/lib/profile-avatar/errors.ts"));
const user = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";
const id = "20000000-0000-4000-8000-000000000001";
const image = (format = "png", width = 8, height = 8) => sharp({ create: { width, height, channels: 3, background: "#456789" } }).toFormat(format).toBuffer();
const gif = (frames = 2, width = 2, height = 1) => {
  const pixels = Buffer.alloc(width * height * frames * 3);
  for (let page = 0; page < frames; page++) pixels.fill(page % 2 ? 250 : 20, width * height * page * 3, width * height * (page + 1) * 3);
  return sharp(pixels, { raw: { width, height: height * frames, channels: 3, pageHeight: height } }).gif({ delay: Array(frames).fill(100) }).toBuffer();
};
const rejected = (action, status) => assert.rejects(action, (error) => error instanceof AvatarError && error.status === status);

function fixture(overrides = {}) {
  const calls = [];
  const home = { user_id: user, gif_allowed: false, media: [] };
  const service = {
    authenticate: async () => user,
    home: async () => home,
    upload: async (...args) => { calls.push(["upload", ...args]); },
    register: async (...args) => { calls.push(["register", ...args]); },
    discard: async (...args) => { calls.push(["discard", ...args]); return null; },
    remove: async (...args) => { calls.push(["remove", ...args]); },
    sign: async (...args) => { calls.push(["sign", ...args]); return `https://storage.example/signed/${args[0]}`; },
    ...overrides,
  };
  return { calls, service, home };
}
function request(method = "GET", body, headers = {}) {
  return new Request(`https://scholar.example/api/profile/avatar?mediaId=${id}`, {
    method, body, headers: { Origin: "https://scholar.example", "X-Profile-User": user, ...headers },
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  });
}

test("free JPEG and PNG are completely decoded and normalized", async () => {
  for (const format of ["jpeg", "png"]) {
    const result = await validateAvatar(await image(format), false);
    assert.equal(result.format, format);
    assert.equal(result.animated, false);
    assert.equal(result.frameCount, 1);
    assert.equal(result.poster, null);
    assert.deepEqual([result.width, result.height], [8, 8]);
    assert.equal((await sharp(result.bytes).metadata()).format, format);
  }
});

test("GIF requires permission by bytes even with a PNG MIME and .png filename", async () => {
  const { service, calls } = fixture();
  const response = await handleAvatarRequest(request("POST", await gif(), { "Content-Type": "image/png", "X-Filename": "avatar.png" }), service);
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0);
});

test("permitted GIF retains animation and produces a separately decoded static PNG poster", async () => {
  const result = await validateAvatar(await gif(), true);
  assert.equal(result.format, "gif");
  assert.equal(result.animated, true);
  assert.equal(result.frameCount, 2);
  assert.deepEqual([result.width, result.height], [2, 1]);
  const poster = await sharp(result.poster).metadata();
  assert.equal(poster.format, "png");
  assert.equal(poster.pages ?? 1, 1);
  assert.deepEqual([poster.width, poster.height], [2, 1]);
  const single = await validateAvatar(await gif(1), true);
  assert.equal(single.animated, false);
  assert.ok(single.poster);
  await rejected(async () => validateAvatar(await gif(1), false), 403);
});

test("dimensions, frame count, decoded corruption, empty and oversized bytes are rejected", async () => {
  await rejected(async () => validateAvatar(await image("png", 1025, 1), false), 400);
  await rejected(async () => validateAvatar(await gif(1, 513), true), 400);
  await rejected(async () => validateAvatar(await gif(101), true), 400);
  await rejected(() => validateAvatar(Buffer.alloc(0), false), 400);
  await rejected(() => validateAvatar(Buffer.alloc(MAX_AVATAR_BYTES + 1), true), 413);
  for (const format of ["jpeg", "png", "gif"]) {
    const bytes = format === "gif" ? await gif() : await image(format);
    await rejected(() => validateAvatar(bytes.subarray(0, Math.floor(bytes.length / 2)), true), 400);
  }
});

test("APNG chunks, SVG/HTML, static and animated WebP cannot bypass format rules", async () => {
  const png = await image();
  const chunk = Buffer.alloc(20);
  chunk.writeUInt32BE(8); chunk.write("acTL", 4); chunk.writeUInt32BE(2, 8);
  await rejected(() => validateAvatar(Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]), true), 400);
  for (const bytes of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), Buffer.from("<html></html>"), await image("webp"), await sharp(await gif(), { animated: true }).webp().toBuffer()]) {
    await rejected(() => validateAvatar(bytes, true), 400);
  }
});

test("streamed body limit does not trust a missing or false Content-Length", async () => {
  await rejected(() => readAvatarBody(request("POST", "x", { "Content-Length": String(MAX_AVATAR_BYTES + 1) })), 413);
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(MAX_AVATAR_BYTES)); controller.enqueue(new Uint8Array(1)); },
    cancel() { cancelled = true; },
  });
  await rejected(() => readAvatarBody(request("POST", stream, { "Content-Length": "1" })), 413);
  assert.equal(cancelled, true);
});

test("authentication, expected account and same-origin checks precede privileged work", async () => {
  for (const [overrides, headers, status] of [
    [{ authenticate: async () => null }, {}, 401],
    [{}, { "X-Profile-User": other }, 401],
    [{}, { Origin: "https://evil.example" }, 403],
    [{}, { "Sec-Fetch-Site": "cross-site" }, 403],
  ]) {
    const { service, calls } = fixture(overrides);
    const response = await handleAvatarRequest(request("POST", await image(), headers), service);
    assert.equal(response.status, status);
    assert.equal(calls.length, 0);
    assert.match(response.headers.get("cache-control"), /no-store/);
  }
});

test("same-origin upload survives Next loopback URL normalization without trusting forwarded hosts", async () => {
  const { service } = fixture();
  const normalized = new Request("http://localhost:3142/api/profile/avatar", {
    method: "POST", body: await image(), headers: {
      Host: "127.0.0.1:3142", Origin: "http://127.0.0.1:3142", "X-Profile-User": user,
      "Sec-Fetch-Site": "same-origin", "X-Forwarded-Host": "untrusted.example",
    },
  });
  assert.equal((await handleAvatarRequest(normalized, service)).status, 201);
  const forgedForwarding = request("POST", await image(), {
    Host: "scholar.example", Origin: "https://evil.example", "X-Forwarded-Host": "evil.example",
  });
  assert.equal((await handleAvatarRequest(forgedForwarding, service)).status, 403);
  assert.equal((await handleAvatarRequest(request("POST", await image(), { Host: "scholar.example/evil" }), service)).status, 403);
});

test("successful upload uses random owner paths, registers verified bytes and leaves selection untouched", async () => {
  const { service, calls, home } = fixture(); home.gif_allowed = true;
  const response = await handleAvatarRequest(request("POST", await gif()), service);
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.match(body.media_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls.map((call) => call[0]), ["upload", "upload", "register"]);
  assert.equal(calls[0][1], `${user}/${body.media_id}/original.gif`);
  assert.equal(calls[1][1], `${user}/${body.media_id}/poster.png`);
  assert.equal(calls[2][1], user);
  assert.equal(calls[2][4].animated, true);
  assert.deepEqual(home.media, []);
});

test("partial Storage failures clean only this upload before registration", async () => {
  const { service, calls, home } = fixture(); home.gif_allowed = true;
  service.upload = async (...args) => { calls.push(["upload", ...args]); if (calls.length === 2) throw new Error("poster failed"); };
  const response = await handleAvatarRequest(request("POST", await gif()), service);
  assert.equal(response.status, 503);
  assert.deepEqual(calls.map((call) => call[0]), ["upload", "upload", "remove"]);
  assert.deepEqual(calls[2][1], [calls[0][1], calls[1][1]]);
});

test("ambiguous registration failure never deletes media without database discard proof", async () => {
  const { service, calls } = fixture({ register: async () => { throw new Error("timeout after commit"); } });
  const response = await handleAvatarRequest(request("POST", await image()), service);
  assert.equal(response.status, 503);
  assert.deepEqual(calls.map((call) => call[0]), ["upload", "discard"]);
  assert.equal((await response.json()).error, "PROFILE_UPLOAD_UNAVAILABLE");
});

test("registration failure cleans a proven never-applied upload", async () => {
  const { service, calls } = fixture({ register: async () => { throw new Error("timeout after commit"); } });
  service.discard = async (owner, mediaId) => ({ original_path: `${owner}/${mediaId}/original.png`, poster_path: null });
  const response = await handleAvatarRequest(request("POST", await image()), service);
  assert.equal(response.status, 503);
  assert.deepEqual(calls.map((call) => call[0]), ["upload", "remove"]);
  assert.equal(calls[1][1][0], calls[0][1]);
});

test("signed URLs are owner-only, re-check GIF permit and expire after 300 seconds", async () => {
  const { service, calls, home } = fixture();
  assert.equal((await handleAvatarRequest(request(), service)).status, 404);
  home.media = [{ id, original_path: `${user}/${id}/original.gif`, poster_path: `${user}/${id}/poster.png`, format: "gif" }];
  assert.equal((await handleAvatarRequest(request(), service)).status, 403);
  assert.equal(calls.length, 0);
  home.gif_allowed = true;
  const response = await handleAvatarRequest(request(), service);
  assert.equal(response.status, 200);
  const urls = await response.json();
  assert.ok(urls.poster_url.endsWith("poster.png"));
  assert.ok(Date.parse(urls.expires_at) - Date.now() <= 300000);
  assert.ok(Date.parse(urls.expires_at) - Date.now() > 298000);
  assert.ok(calls.every((call) => call[0] === "sign" && call[2] === 300));
});

test("discard uses verified user ID and respects database active-avatar denial", async () => {
  const { service, calls } = fixture();
  service.discard = async (owner, mediaId) => { calls.push(["discard", owner, mediaId]); throw new AvatarError(403, "PROFILE_MEDIA_IN_USE"); };
  const response = await handleAvatarRequest(request("DELETE"), service);
  assert.equal(response.status, 403);
  assert.deepEqual(calls, [["discard", user, id]]);
  service.discard = async () => ({ original_path: `${other}/${id}/original.png`, poster_path: null });
  assert.equal((await handleAvatarRequest(request("DELETE"), service)).status, 503);
  assert.equal(calls.length, 1);
});

test("public signed URLs require the consent-scoped media resolver and validate target paths", async()=>{
  const {service,calls}=fixture();
  const url=`https://scholar.example/api/profile/avatar?mediaId=${id}&targetUserId=${other}`;
  const req=()=>new Request(url,{headers:{"X-Profile-User":user}});
  assert.equal((await handleAvatarRequest(req(),service)).status,404);
  service.publicMedia=async(target,media)=>{assert.equal(target,other);assert.equal(media,id);return {id,format:"png",original_path:`${other}/${id}/original.png`,poster_path:null};};
  assert.equal((await handleAvatarRequest(req(),service)).status,200);
  assert.equal(calls[0][1],`${other}/${id}/original.png`);
  service.publicMedia=async()=>({id,format:"png",original_path:`${user}/${id}/original.png`,poster_path:null});
  assert.equal((await handleAvatarRequest(req(),service)).status,503);
});

test("banner upload requires the server permission and keeps static purpose in registration",async()=>{
  const {service,home,calls}=fixture();
  const req=async()=>new Request("https://scholar.example/api/profile/avatar?purpose=banner",{method:"POST",body:await image(),headers:{Origin:"https://scholar.example","X-Profile-User":user}});
  assert.equal((await handleAvatarRequest(await req(),service)).status,403);
  assert.equal(calls.length,0);
  home.banner_allowed=true;
  assert.equal((await handleAvatarRequest(await req(),service)).status,201);
  assert.equal(calls.find(call=>call[0]==="register")[5],"banner");
});

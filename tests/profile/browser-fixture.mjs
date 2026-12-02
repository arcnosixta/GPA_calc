// Local Auth/Storage transport, real SQL and RLS. Never connects to cloud data.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { addUsers, applyFixture, fund, pendingFinalRound, users } from "../gamification/shop-fixture.mjs";

export { users };
export function authUser(id) {
  return { id, email: "profile@example.test", aud: "authenticated", role: "authenticated", app_metadata: {}, user_metadata: {}, created_at: "2026-12-02T00:00:00Z" };
}
export function sessionCookie(user, base) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const token = `${Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub: user, exp })).toString("base64url")}.fixture`;
  const session = { access_token: token, refresh_token: "fixture", expires_at: exp, expires_in: 3600, token_type: "bearer", user: authUser(user) };
  return { name: "sb-127-auth-token", value: "base64-" + Buffer.from(JSON.stringify(session)).toString("base64url"), url: base };
}

export async function createProfileFixture({ appPort = 3142, apiPort = 3152 } = {}) {
  const base = `http://127.0.0.1:${appPort}`;
  const api = `http://127.0.0.1:${apiPort}`;
  const db = new PGlite();
  const adapter = { query: (sql, params) => params ? db.query(sql, params) : db.exec(sql).then((rows) => rows.at(-1)) };
  await applyFixture(adapter);
  await addUsers(adapter);
  await db.exec("update public.profiles set first_name='Профиль', last_name='Тестовый', group_id='is-24-1'");
  await fund(adapter, users[0], 470, 0);
  const duel = await pendingFinalRound(adapter);
  await db.query("select private.quiz_finish($1)", [duel]);
  const objects = new Map(), signatures = new Map();
  const flags = { failSave: false, failUpload: false, failImage: false, expireSession: false, failExperience: false, failCalendarWriteResponse: false };
  const calls = { signed: 0, uploads: 0, reads: [], sets: [], experienceReads: [] };
  let queue = Promise.resolve();
  function serial(action) {
    const pending = queue.then(action);
    queue = pending.catch(() => {});
    return pending;
  }
  async function asRole(user, role, action) {
    await db.exec("begin");
    try {
      await db.query("select set_config('request.jwt.claim.sub',$1,true)", [user ?? ""]);
      await db.exec(`set local role ${role}`);
      const result = await action();
      await db.exec("commit");
      return result;
    } catch (error) { await db.exec("rollback"); throw error; }
  }
  const rpcArgs = {
    shop_home: [], shop_purchase: ["p_item_id", "p_request_id", "p_expected_price_coins"],
    experience_summary: [], gamification_home: [], gamification_set_ranking: ["p_enabled"], quiz_state: [], quiz_join: [], quiz_leave: [],
    sync_group_plan: [], weekly_gradebook_get: ["p_student_subject_id"],
    weekly_gradebook_save: ["p_student_subject_id", "p_weeks", "p_rk1", "p_rk2", "p_exam"],
    profile_customization_home: [], profile_customization_set: ["p_avatar_media_id", "p_frame_item_id", "p_board_item_id"],
    profile_media_register: ["p_user_id", "p_media_id", "p_original_path", "p_poster_path", "p_format", "p_animated", "p_width", "p_height", "p_frame_count", "p_byte_size"],
    profile_media_discard: ["p_user_id", "p_media_id"],
  };
  const server = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", base);
    response.setHeader("Access-Control-Allow-Headers", "apikey,authorization,content-type,x-client-info,accept,prefer,accept-profile,content-profile,range,x-supabase-api-version,x-upsert,cache-control");
    response.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,PATCH,OPTIONS");
    response.setHeader("Content-Type", "application/json");
    const json = (value, status = 200) => { response.statusCode = status; response.end(JSON.stringify(value)); };
    if (request.method === "OPTIONS") { response.end(); return; }
    try {
      const url = new URL(request.url, api);
      if (url.pathname.startsWith("/storage/v1/object/sign/") && request.method === "GET") {
        const signed = signatures.get(url.searchParams.get("token"));
        if (!signed || signed.expires < Date.now() || flags.failImage) { json({ message: "Expired fixture signature" }, 403); return; }
        const object = objects.get(signed.path);
        if (!object) { json({ message: "Missing object" }, 404); return; }
        calls.reads.push(signed.path);
        response.setHeader("Content-Type", object.mime);
        response.setHeader("Cache-Control", "no-store");
        response.end(object.bytes); return;
      }
      const token = request.headers.authorization?.replace(/^Bearer /, "");
      const service = token === "fixture-service-role";
      let user;
      try { user = JSON.parse(Buffer.from(token.split(".")[1], "base64url")).sub; } catch { /* fixture token */ }
      if (!service && (!users.includes(user) || flags.expireSession)) { json({ message: "Fixture session required" }, 401); return; }
      if (url.pathname === "/auth/v1/user") { json(authUser(user)); return; }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      if (url.pathname.startsWith("/storage/v1/object/") && service) {
        const prefix = "/storage/v1/object/";
        if (url.pathname.startsWith(prefix + "sign/") && request.method === "POST") {
          const path = decodeURIComponent(url.pathname.slice((prefix + "sign/").length));
          if (!objects.has(path)) { json({ message: "Object not found" }, 404); return; }
          const id = randomUUID();
          const body = JSON.parse(bytes);
          signatures.set(id, { path, expires: Date.now() + body.expiresIn * 1000 });
          calls.signed++;
          json({ signedURL: `/object/sign/${path}?token=${id}` }); return;
        }
        if (request.method === "POST") {
          if (flags.failUpload) { json({ message: "Fixture storage unavailable" }, 503); return; }
          const path = decodeURIComponent(url.pathname.slice(prefix.length));
          objects.set(path, { bytes, mime: request.headers["content-type"] }); calls.uploads++;
          json({ Key: path, Id: randomUUID() }); return;
        }
        if (request.method === "DELETE") {
          const bucket = url.pathname.slice(prefix.length);
          for (const path of JSON.parse(bytes).prefixes) objects.delete(`${bucket}/${path}`);
          json([]); return;
        }
      }
      const body = bytes.length ? JSON.parse(bytes) : {};
      const name = url.pathname.split("/").pop();
      if (url.pathname === "/rest/v1/rpc/calendar_periods_save") {
        const { rows } = await serial(() => asRole(user, "authenticated", () => db.query(
          "select to_jsonb(period) as period from public.calendar_periods_save($1,$2,$3) period",
          [body.p_term_id, body.p_calendar_id, JSON.stringify(body.p_periods)],
        )));
        if (flags.failCalendarWriteResponse) { json({ code: "NETWORK", message: "Fixture lost the write response" }, 503); return; }
        json(rows.map(({ period }) => period)); return;
      }
      if (url.pathname.includes("/rpc/") && Object.hasOwn(rpcArgs, name)) {
        if (name === "experience_summary") {
          calls.experienceReads.push(user);
          if (flags.failExperience) { json({ message: "Fixture experience unavailable" }, 503); return; }
        }
        if (name === "profile_customization_set") {
          calls.sets.push(body);
          if (flags.failSave) { json({ message: "Fixture save unavailable" }, 503); return; }
        }
        const args = rpcArgs[name].map((key) => key === "p_weeks" ? JSON.stringify(body[key]) : body[key]);
        const value = await serial(() => asRole(user, service ? "service_role" : "authenticated", async () => (await db.query(
          `select public.${name}(${args.map((_, i) => `$${i + 1}`).join(",")}) as result`, args,
        )).rows[0].result));
        json(value); return;
      }
      if (["profiles", "user_roles", "universities", "programs", "study_groups", "student_results", "grade_forecasts",
        "subjects", "semesters", "study_plan_items", "moderator_groups", "academic_calendars", "academic_sources",
        "calendar_terms"].includes(name) && request.method === "GET") {
        const select = name === "calendar_terms"
          ? "select t.*, coalesce((select jsonb_agg(to_jsonb(p)) from public.calendar_periods p where p.term_id=t.id),'[]'::jsonb) as calendar_periods from public.calendar_terms t"
          : `select * from public.${name}`;
        const rows = await serial(() => asRole(user, "authenticated", async () => (await db.query(select)).rows));
        const selected = rows.filter((row) => [...url.searchParams].every(([key, value]) => {
          if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
          if (value.startsWith("in.(")) return value.slice(4, -1).split(",").includes(String(row[key]));
          if (value === "is.null") return row[key] === null;
          return true;
        }));
        json(request.headers.accept?.includes("vnd.pgrst.object") ? selected[0] : selected); return;
      }
      if (name === "profiles" && request.method === "PATCH") {
        const target = url.searchParams.get("id")?.replace(/^eq\./, "");
        const row = await serial(() => asRole(user, "authenticated", async () => (await db.query(
          "update public.profiles set first_name=$1,last_name=$2,group_id=$3 where id=$4 returning *",
          [body.first_name, body.last_name, body.group_id, target],
        )).rows[0]));
        json(row); return;
      }
      json({ message: "Unsupported fixture endpoint" }, 404);
    } catch (error) { json({ code: error.code ?? "FIXTURE", message: error.message }, 400); }
  });
  await new Promise((done) => server.listen(apiPort, "127.0.0.1", done));
  return { base, api, db, flags, calls, objects, serial,
    query: (sql, args) => serial(() => db.query(sql, args)),
    queryAsUser: (user, sql, args) => serial(() => asRole(user, "authenticated", () => db.query(sql, args))),
    async close() { server.closeAllConnections(); await new Promise((done) => server.close(done)); await queue; await db.close(); },
  };
}

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { after, afterEach, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const enabled = Boolean(process.env.CALENDAR_PG_URL && process.env.CALENDAR_PG_CLIENT);
const databaseName = "calendar_qa_" + process.pid + "_" + randomUUID().slice(0, 8);
const moderator = "89000000-0000-4000-8000-000000000003";
const admin = "89000000-0000-4000-8000-000000000004";
let Client;
let maintenance;
let created = false;
let databaseUrl;
let owner;
const sessions = [];

async function connect(user) {
  const client = new Client({ connectionString: databaseUrl.toString(), application_name: "calendar-qa" });
  await client.connect();
  sessions.push(client);
  await client.query("set statement_timeout='10s'; set lock_timeout='8s'");
  if (user) {
    await client.query("begin");
    await client.query("select set_config('request.jwt.claim.sub',$1,true)", [user]);
    await client.query("set local role authenticated");
  }
  return client;
}

const weeks = (kind, start_week, end_week = start_week) => ({ kind, range_kind: "weeks", start_week, end_week });
const save = (client, periods) => client.query(
  "select * from public.calendar_periods_save('calendar-race-term','calendar-race',$1)",
  [JSON.stringify(periods)],
);
const legacyPatch = (client, first, last = first) => client.query(
  "update public.calendar_terms set rk1=$1 where id='calendar-race-term' returning id",
  [JSON.stringify({ kind: "weeks", start: first, end: last })],
);

async function waitForLock(client) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const { rows: [state] } = await owner.query(
      "select state,wait_event_type from pg_stat_activity where pid=$1",
      [client.processID],
    );
    if (state?.state === "active" && state.wait_event_type === "Lock") return;
    await delay(20);
  }
  assert.fail("Concurrent backend did not wait for a PostgreSQL lock");
}

describe("calendar period writes in independent PostgreSQL sessions", { skip: !enabled, concurrency: false }, () => {
  before(async () => {
    databaseUrl = new URL(process.env.CALENDAR_PG_URL);
    assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(databaseUrl.hostname),
      "Calendar races require a disposable local PostgreSQL cluster");
    ({ Client } = createRequire(import.meta.url)(process.env.CALENDAR_PG_CLIENT));
    maintenance = new Client({ connectionString: databaseUrl.toString() });
    await maintenance.connect();
    await maintenance.query("create database " + databaseName);
    created = true;
    databaseUrl.pathname = "/" + databaseName;
    owner = await connect();
    for (const [role, attributes] of [["anon", ""], ["authenticated", ""], ["service_role", "bypassrls"]]) {
      await owner.query("do $$ begin create role " + role + " nologin " + attributes +
        "; exception when duplicate_object or unique_violation then null; end $$");
    }
    await owner.query(
      "create schema auth;" +
      "create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb not null default '{}');" +
      "create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;" +
      "grant usage on schema auth to anon,authenticated,service_role;" +
      "grant execute on function auth.uid() to anon,authenticated,service_role;",
    );
    const migrations = new URL("../../supabase/migrations/", import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
      await owner.query(await readFile(new URL(file, migrations), "utf8"));
    }
    await owner.query("insert into auth.users(id) values($1),($2)", [moderator, admin]);
    await owner.query("update public.user_roles set role='moderator' where user_id=$1", [moderator]);
    await owner.query("update public.user_roles set role='admin' where user_id=$1", [admin]);
    await owner.query("insert into public.universities(id,name,created_by) values('calendar-race-u','Calendar race QA',$1)", [moderator]);
    await owner.query(
      "insert into public.academic_sources(id,university_id,academic_year,title,url,checked_at,scope) " +
      "values('calendar-race-source','calendar-race-u','2027-2028','Verified fixture','https://example.com/schedule.pdf','2027-09-01','QA');" +
      "insert into public.academic_calendars(id,university_id,academic_year,scope,status,source_id) " +
      "values('calendar-race','calendar-race-u','2027-2028','QA','local','calendar-race-source');" +
      "insert into public.calendar_terms(id,calendar_id,season) values('calendar-race-term','calendar-race','autumn');",
    );
  });

  afterEach(async () => {
    for (const client of sessions.filter((client) => client !== owner)) {
      await client.query("rollback").catch(() => {});
      await client.end();
      sessions.splice(sessions.indexOf(client), 1);
    }
  });

  after(async () => {
    for (const client of sessions) await client.end().catch(() => {});
    if (maintenance) {
      if (created) await maintenance.query("drop database " + databaseName);
      await maintenance.end();
    }
  });

  test("a concurrent legacy patch preserves the typed writer's study changes and session", async () => {
    const typed = await connect(moderator);
    const oldClient = await connect(moderator);
    await save(typed, [weeks("study", 2, 16), weeks("rk1", 7), weeks("rk2", 14), weeks("session", 17, 20)]);
    const pending = legacyPatch(oldClient, 8).then((result) => ({ result }), (error) => ({ error }));
    await waitForLock(oldClient);
    await typed.query("commit");
    const { result, error } = await pending;
    assert.ifError(error);
    assert.equal(result.rowCount, 1);
    await oldClient.query("commit");

    const { rows } = await owner.query(
      "select kind,start_week,end_week from public.calendar_periods where term_id='calendar-race-term' order by kind",
    );
    assert.deepEqual(rows, [
      { kind: "rk1", start_week: 8, end_week: 8 },
      { kind: "rk2", start_week: 14, end_week: 14 },
      { kind: "session", start_week: 17, end_week: 20 },
      { kind: "study", start_week: 2, end_week: 16 },
    ]);
    const { rows: [projection] } = await owner.query(
      "select period,rk1,rk2 from public.calendar_terms where id='calendar-race-term'",
    );
    assert.deepEqual(projection, {
      period: { kind: "weeks", start: 2, end: 16 },
      rk1: { kind: "weeks", start: 8, end: 8 },
      rk2: { kind: "weeks", start: 14, end: 14 },
    });
  });

  test("promotion to official while a moderator waits blocks both legacy and typed writes", async () => {
    const readPeriods = async () => (await owner.query(
      "select * from public.calendar_periods where term_id='calendar-race-term' order by kind",
    )).rows;
    const original = await readPeriods();
    for (const write of [(client) => legacyPatch(client, 9), (client) => save(client, [weeks("session", 21, 24)])]) {
      await owner.query("update public.academic_calendars set status='local' where id='calendar-race'");
      const publishing = await connect(admin);
      const editing = await connect(moderator);
      await publishing.query("update public.academic_calendars set status='official' where id='calendar-race'");
      const pending = write(editing).then((result) => ({ result }), (error) => ({ error }));
      await waitForLock(editing);
      await publishing.query("commit");
      const { error } = await pending;
      assert.equal(error?.code, "42501");
      await editing.query("rollback");
      assert.deepEqual(await readPeriods(), original);
    }
  });
});

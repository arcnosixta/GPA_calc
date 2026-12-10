import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const ok = (data) => ({ data, error: null });
const identity = { id: "term", calendar_id: "calendar", season: "autumn" };
const weeks = (kind, start_week, end_week = start_week) => ({ kind, range_kind: "weeks", start_week, end_week, starts_on: null, ends_on: null });
const dates = (kind, starts_on, ends_on = starts_on) => ({ kind, range_kind: "dates", starts_on, ends_on, start_week: null, end_week: null });
const rows = (...periods) => periods.map((period) => ({ ...period, id: `row-${period.kind}`, term_id: identity.id }));
const original = {
  ...identity, period: { kind: "weeks", start: 1, end: 15 },
  rk1: { kind: "weeks", start: 7, end: 7 }, rk2: { kind: "weeks", start: 14, end: 14 }, session: null,
};
const originalPeriods = [weeks("study", 1, 15), weeks("rk1", 7), weeks("rk2", 14)];

function fixture(responses = []) {
  const calls = [], cache = new Map();
  function respond(name) {
    assert.ok(responses.length, `Unexpected request to ${name}`);
    return Promise.resolve(responses.shift());
  }
  const client = {
    auth: { getUser: async () => ok({ user: { id: "verified-user" } }) },
    rpc(name, payload) {
      calls.push({ name, payload });
      return respond(name);
    },
    from(table) {
      const call = { table, steps: [] }; calls.push(call);
      const builder = {};
      for (const name of ["select", "update", "eq", "in", "single"]) builder[name] = (...args) => { call.steps.push([name, ...args]); return builder; };
      builder.then = (success, failure) => respond(table).then(success, failure);
      return builder;
    },
  };
  function load(path) {
    if (cache.has(path)) return cache.get(path).exports;
    const loadedModule = { exports: {} }; cache.set(path, loadedModule);
    const source = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    function require(specifier) {
      if (specifier === "@/lib/supabase/client") return { createBrowserSupabaseClient: () => client };
      const base = specifier.startsWith("@/") ? resolve(root, "src", specifier.slice(2)) : resolve(dirname(path), specifier);
      const filename = [base + ".ts", base + ".tsx"].find(existsSync);
      assert.ok(filename, specifier); return load(filename);
    }
    new Script(`(function(require,module,exports){${source}\n})`, { filename: path }).runInThisContext()(require, loadedModule, loadedModule.exports);
    return loadedModule.exports;
  }
  return { calls, client, calendars: load(resolve(root, "src/lib/data/calendars.ts")), student: load(resolve(root, "src/lib/data/student.ts")) };
}

test("management and student calendar use the same read function and scope", async () => {
  const saved = { id: "calendar", university_id: "esil", academic_year: "2026-2027" };
  const { calendars, student, calls } = fixture([
    ok([saved]),
    ok([{ ...identity, period: { kind: "weeks", start: 1, end: 53 }, calendar_periods: rows(...originalPeriods) }]),
    ok([{ id: "source" }]),
  ]);
  assert.equal(calendars.readCalendars, student.readCalendars);
  assert.deepEqual(await calendars.readCalendars("esil", "2026-2027"), { calendars: [saved], terms: [original], sources: [{ id: "source" }] });
  assert.ok(calls[0].steps.some((step) => step[0] === "eq" && step[1] === "university_id" && step[2] === "esil"));
  assert.ok(calls[0].steps.some((step) => step[0] === "eq" && step[1] === "academic_year" && step[2] === "2026-2027"));
  assert.ok(calls[0].steps.some((step) => step[0] === "in" && step[1] === "status" && step[2].join(",") === "official,local"));
  assert.match(calls.find((call) => call.table === "calendar_terms").steps[0][1], /calendar_periods\(id,term_id,kind,range_kind,starts_on,ends_on,start_week,end_week\)/);
});

test("study, checkpoints and leap-day session save in one request with immutable keys and season", async () => {
  const changed = { ...original, rk1: { kind: "weeks", start: 7, end: 8 }, session: { kind: "dates", start: "2028-02-29", end: "2028-03-03" } };
  const periods = [weeks("study", 1, 15), weeks("rk1", 7, 8), weeks("rk2", 14), dates("session", "2028-02-29", "2028-03-03")];
  const { calendars, calls } = fixture([ok(rows(...periods).reverse())]);
  const result = await calendars.saveCalendarTerm(original, "2027-2028", { ...changed, id: "foreign-term", calendar_id: "foreign-calendar", season: "spring" });
  assert.deepEqual(result, changed);
  assert.deepEqual(calls, [{ name: "calendar_periods_save", payload: { p_term_id: identity.id, p_calendar_id: identity.calendar_id, p_periods: periods } }]);
});

test("invalid or out-of-year calendar values fail before database writes", async () => {
  const { calendars, calls } = fixture();
  await assert.rejects(calendars.saveCalendarTerm(original, "2026-2027", { ...original, rk1: { kind: "weeks", start: 0, end: 7 } }));
  await assert.rejects(calendars.saveCalendarTerm(original, "2026-2027", { ...original, rk1: { kind: "weeks", start: 7, end: 14 } }));
  await assert.rejects(calendars.saveCalendarTerm(original, "2026-2027", { ...original, rk1: { kind: "dates", start: "2028-01-01", end: "2028-01-02" } }));
  await assert.rejects(calendars.saveCalendarTerm(original, "2026-2027", { ...original, rk1: { kind: "dates", start: "2027-02-29", end: "2027-02-29" } }));
  await assert.rejects(calendars.saveCalendarTerm(original, "2026-2027", { ...original, session: { kind: "dates", start: "2027-05-11", end: "2027-05-08" } }));
  await assert.rejects(calendars.saveCalendarTerm(original, "2026-2027", { ...original, session: { kind: "weeks", start: 17, end: 17.5 } }));
  await assert.rejects(calendars.saveCalendarTerm(original, "2026-2027", { ...original, rk1: { kind: "weeks", start: 1, end: 2 }, period: { kind: "weeks", start: 2, end: 15 } }));
  assert.equal(calls.length, 0);
});

test("RLS rejection, missing rows and a wrong returned term cannot confirm saving", async () => {
  await assert.rejects(fixture([{ data: null, error: { code: "42501" } }]).calendars.saveCalendarTerm(original, "2026-2027", original), { code: "42501" });
  await assert.rejects(fixture([ok(null)]).calendars.saveCalendarTerm(original, "2026-2027", original), /не подтверждено/);
  await assert.rejects(fixture([ok([])]).calendars.saveCalendarTerm(original, "2026-2027", original), /не подтверждено/);
  const foreign = rows(...originalPeriods).map((period) => ({ ...period, term_id: "another" }));
  await assert.rejects(fixture([ok(foreign)]).calendars.saveCalendarTerm(original, "2026-2027", original), /не подтверждено/);
});

test("repeated save targets one existing term and uses the same request", async () => {
  const { calendars, calls } = fixture([ok(rows(...originalPeriods)), ok(rows(...originalPeriods))]);
  await calendars.saveCalendarTerm(original, "2026-2027", original);
  await calendars.saveCalendarTerm(original, "2026-2027", original);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, "calendar_periods_save");
  assert.deepEqual(calls[0], calls[1]);
});

test("omitting all periods removes all published ranges and an authenticated refresh confirms empty state", async () => {
  const empty = { ...identity, period: null, rk1: null, rk2: null, session: null };
  const { calendars, calls } = fixture([ok([]), ok({ ...identity, calendar_periods: [] })]);
  assert.deepEqual(await calendars.saveCalendarTerm(original, "2026-2027", empty), empty);
  assert.deepEqual(await calendars.readCalendarTerm(original), empty);
  assert.deepEqual(calls[0].payload.p_periods, []);
  assert.deepEqual(calls[1].steps.slice(1), [["eq", "id", identity.id], ["eq", "calendar_id", identity.calendar_id], ["single"]]);
});

test("a malformed relational response is surfaced as an error rather than unpublished dates", async () => {
  const duplicate = rows(weeks("rk1", 5), weeks("rk1", 6));
  const { calendars } = fixture([ok([{ id: "calendar" }]), ok([{ ...identity, calendar_periods: duplicate }]), ok([])]);
  await assert.rejects(calendars.readCalendars("esil", "2026-2027"), /Не удалось прочитать сроки/);
});

test("only the missing calendar relationship allows read-only legacy compatibility", async () => {
  const missing = { code: "PGRST200", message: "Could not find a relationship between 'calendar_terms' and 'calendar_periods'", details: "" };
  const calendar = { id: identity.calendar_id };
  const { calendars, calls } = fixture([
    ok([calendar]), { data: null, error: missing }, ok([]), ok([original]),
  ]);
  assert.deepEqual((await calendars.readCalendars("esil", "2026-2027")).terms, [original]);
  const termQueries = calls.filter((call) => call.table === "calendar_terms");
  assert.equal(termQueries.length, 2);
  assert.equal(termQueries[1].steps[0][1], "id,calendar_id,season,period,rk1,rk2");
  for (const error of [{ ...missing, code: "42501" }, { ...missing, message: "Missing unrelated relationship" }]) {
    const denied = fixture([ok([calendar]), { data: null, error }, ok([])]);
    await assert.rejects(denied.calendars.readCalendars("esil", "2026-2027"), error);
    assert.equal(denied.calls.filter((call) => call.table === "calendar_terms").length, 1);
  }
  const prior = fixture([{ data: null, error: { code: "PGRST202", message: "Could not find public.calendar_periods_save" } }]);
  await assert.rejects(prior.calendars.saveCalendarTerm(original, "2026-2027", original), /после обновления сервера/);
  assert.equal(prior.calls.length, 1, "No legacy write is attempted");
});

test("calendar metadata saves separately without moving university or academic year", async () => {
  const fields = { scope: " Bachelor ", status: "official", source_id: "source" };
  const { calendars, calls } = fixture([ok({ id: "calendar", ...fields })]);
  await calendars.saveCalendarMetadata("calendar", fields);
  assert.deepEqual(calls[0].steps[0], ["update", { scope: "Bachelor", status: "official", source_id: "source" }]);
  const invalid = fixture();
  await assert.rejects(invalid.calendars.saveCalendarMetadata("calendar", { ...fields, source_id: null }), /источник/);
  await assert.rejects(invalid.calendars.saveCalendarMetadata("calendar", { ...fields, status: "example" }), /статус/);
  assert.equal(invalid.calls.length, 0);
});

test("source keeps parent IDs and rejects insecure URL and impossible date", async () => {
  const fields = { title: " Calendar ", scope: " Bachelor ", url: "https://example.edu/calendar.pdf", checked_at: "2026-11-25", note: " Checked " };
  const { calendars, calls } = fixture([ok({ id: "source", ...fields })]);
  await calendars.saveCalendarSource("source", fields);
  assert.deepEqual(calls[0].steps[0], ["update", { ...fields, title: "Calendar", scope: "Bachelor", note: "Checked" }]);
  const invalid = fixture();
  await assert.rejects(invalid.calendars.saveCalendarSource("source", { ...fields, url: "javascript:alert(1)" }), /HTTPS/);
  await assert.rejects(invalid.calendars.saveCalendarSource("source", { ...fields, checked_at: "2026-02-30" }), /дату/);
  assert.equal(invalid.calls.length, 0);
});

test("missing auth session prevents calendar updates", async () => {
  const { calendars, client, calls } = fixture();
  client.auth.getUser = async () => ok({ user: null });
  await assert.rejects(calendars.saveCalendarTerm(original, "2026-2027", original), /Сеанс/);
  assert.equal(calls.length, 0);
});

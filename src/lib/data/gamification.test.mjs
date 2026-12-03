import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./gamification.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const me = { user_id: "me", display_name: "Студент", ranking_enabled: false, gpa: null, graded_credits: 0, graded_subjects: 0, perfect_gpa: false, growth: null, baseline_gpa: null, comparison_gpa: null, comparison_credits: 0, compared_subjects: 0 };
const home = { basis: "weekly_v1", available_weeks: [1,2,3], period: { academic_year: "2026-2027", term: 1, week: 3, previous_week: 2 }, me, rankings: { gpa: [], growth: [] } };
const quiz = { server_now: "2026-11-30T12:00:00Z", online_count: 1, wallet: { coins: 0, xp: 0 }, match: null };

function adapter(result) {
  const calls = [];
  const client = { rpc(name, args) {
    const call = { name, args };
    calls.push(call);
    const response = {
      abortSignal(signal) { call.signal = signal; return response; },
      then(resolve, reject) { return Promise.resolve(result ?? { data: name.startsWith("weekly_gamification") ? home : quiz, error: null }).then(resolve, reject); },
    };
    return response;
  } };
  const context = createContext({ exports: {}, require: (name) => name.includes("supabase/client")
    ? { createBrowserSupabaseClient: () => client } : { invalid: (message) => { throw new Error(message); } } });
  new Script(outputText).runInContext(context);
  return { ...context.exports, calls };
}
test("ranking consent uses the authenticated RPC and exact boolean argument", async () => {
  const api = adapter();
  const signal = new AbortController().signal;
  assert.equal((await api.readGamificationHome(signal)).me.gpa, null);
  await api.setRankingParticipation(true);
  assert.equal(api.calls[0].name, "weekly_gamification_home");
  assert.equal(api.calls[0].signal, signal);
  assert.equal(api.calls[1].name, "weekly_gamification_set_ranking");
  assert.equal(api.calls[1].args.p_enabled, true);
});
test("quiz calls preserve server match, round and zero-based choice", async () => {
  const api = adapter();
  await api.readQuizState(); await api.joinQuiz(); await api.leaveQuiz();
  await api.answerQuiz("match-id", 4, 0);
  assert.deepEqual(api.calls.map((call) => call.name), ["quiz_state", "quiz_join", "quiz_leave", "quiz_answer"]);
  assert.equal(api.calls[3].args.p_match_id, "match-id");
  assert.equal(api.calls[3].args.p_round, 4);
  assert.equal(api.calls[3].args.p_choice, 0);
});
test("invalid choices never reach an RPC", async () => {
  const api = adapter();
  await assert.rejects(api.answerQuiz("match", 1, 4));
  await assert.rejects(api.answerQuiz("match", 0, 2));
  assert.equal(api.calls.length, 0);
});
test("server errors and malformed JSON are surfaced without invented results", async () => {
  const failure = { code: "42501" };
  await assert.rejects(adapter({ data: null, error: failure }).readGamificationHome(), (error) => error === failure);
  await assert.rejects(adapter({ data: { ...home, me: { ...me, gpa: "4.0" } }, error: null }).readGamificationHome());
  await assert.rejects(adapter({ data: { ...quiz, wallet: { coins: -30, xp: 0 } }, error: null }).readQuizState());
});


test("initial period is server-selected; optional fields are omitted rather than null", async () => {
  const api = adapter();
  const value = await api.readGamificationHome(undefined, { academic_year: undefined, term: undefined, week: undefined });
  assert.equal(value.period.week, 3);
  assert.equal(Object.keys(api.calls[0].args).length, 0);
  await api.setRankingParticipation(false);
  assert.equal(Object.keys(api.calls[1].args).join(), "p_enabled");
  assert.equal(api.calls[1].args.p_enabled, false);
});

test("period changes send the exact year, term and week to both weekly RPCs", async () => {
  const period = { academic_year: "2025-2026", term: 2, week: 14 };
  const data = { ...home, period: { ...period, previous_week: 13 } };
  const api = adapter({ data, error: null });
  await api.readGamificationHome(undefined, period);
  await api.setRankingParticipation(true, undefined, period);
  assert.equal(JSON.stringify(api.calls[0].args), JSON.stringify({ p_academic_year: "2025-2026", p_term: 2, p_week: 14 }));
  assert.equal(JSON.stringify(api.calls[1].args), JSON.stringify({ p_enabled: true, p_academic_year: "2025-2026", p_term: 2, p_week: 14 }));
});

test("invalid periods and consent never reach the network", async () => {
  for (const period of [{ academic_year: "2026-2028" }, { academic_year: "26-27" }, { academic_year: null }, { term: 0 }, { term: "1" }, { week: 0 }, { week: 16 }, { week: 1.5 }]) {
    const api = adapter();
    await assert.rejects(api.readGamificationHome(undefined, period));
    await assert.rejects(api.setRankingParticipation(true, undefined, period));
    assert.equal(api.calls.length, 0);
  }
  const api = adapter(); await assert.rejects(api.setRankingParticipation("true")); assert.equal(api.calls.length, 0);
});

test("unknown baselines and negative or zero personal growth remain factual", async () => {
  for (const growth of [null, 0, -0.5]) {
    const metrics = { ...me, gpa: 2, graded_credits: 8, graded_subjects: 2, growth,
      baseline_gpa: growth === null ? null : 2.5, comparison_gpa: growth === null ? null : 2.5 + growth,
      comparison_credits: growth === null ? 0 : 3, compared_subjects: growth === null ? 0 : 1 };
    const value = await adapter({ data: { ...home, me: metrics }, error: null }).readGamificationHome();
    assert.equal(value.me.growth, growth); assert.equal(value.me.gpa, 2);
    assert.equal(value.me.comparison_gpa, metrics.comparison_gpa);
  }
});

test("first week has no previous week; old 30-day DTO and malformed coverage are rejected", async () => {
  const first = { ...home, period: { ...home.period, week: 1, previous_week: null } };
  assert.equal((await adapter({ data: first, error: null }).readGamificationHome()).period.previous_week, null);
  for (const data of [
    { period_days: 30, me, rankings: { gpa: [], growth: [] } },
    { ...home, period: { ...home.period, week: 1, previous_week: 0 } },
    { ...home, me: { ...me, compared_subjects: -1 } },
    { ...home, me: { ...me, comparison_gpa: "4.0" } },
    { ...home, me: { ...me, graded_subjects: undefined } },
  ]) await assert.rejects(adapter({ data, error: null }).readGamificationHome());
});

test("a stale period response or an aborted request cannot replace the chosen week", async () => {
  await assert.rejects(adapter().readGamificationHome(undefined, { week: 4 }), /period/);
  const abort = new AbortController(); abort.abort();
  const api = adapter(); await assert.rejects(api.readGamificationHome(abort.signal), { name: "AbortError" });
  assert.equal(api.calls.length, 0);
});

test("ranking rows require paired coverage and retain comparison GPA separately", async () => {
  const row = { ...me, rank: 1, user_id: "peer", group_name: "IS-24", university_name: "AIU", gpa: 3, graded_credits: 8, graded_subjects: 2,
    growth: 1, baseline_gpa: 2, comparison_gpa: 3, comparison_credits: 3, compared_subjects: 1 };
  const data = { ...home, rankings: { gpa: [row], growth: [row] } };
  assert.equal((await adapter({ data, error: null }).readGamificationHome()).rankings.growth[0].comparison_credits, 3);
  await assert.rejects(adapter({ data: { ...data, rankings: { gpa: [{ ...row, gpa: null }], growth: [] } }, error: null }).readGamificationHome());
});

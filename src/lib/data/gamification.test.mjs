import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./gamification.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
const me = { user_id: "me", display_name: "Студент", ranking_enabled: false, gpa: null, graded_credits: 0, perfect_gpa: false, growth: null, baseline_gpa: null, history_started_at: null };
const home = { period_days: 30, me, rankings: { gpa: [], growth: [] } };
const quiz = { server_now: "2026-11-30T12:00:00Z", online_count: 1, wallet: { coins: 0, xp: 0 }, match: null };

function adapter(result) {
  const calls = [];
  const client = { rpc(name, args) {
    const call = { name, args };
    calls.push(call);
    const response = {
      abortSignal(signal) { call.signal = signal; return response; },
      then(resolve, reject) { return Promise.resolve(result ?? { data: name.startsWith("gamification") ? home : quiz, error: null }).then(resolve, reject); },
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
  assert.equal(api.calls[0].name, "gamification_home");
  assert.equal(api.calls[0].signal, signal);
  assert.equal(api.calls[1].name, "gamification_set_ranking");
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

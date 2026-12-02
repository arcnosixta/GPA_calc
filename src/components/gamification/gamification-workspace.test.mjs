import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const code = ts.transpileModule(readFileSync(new URL("./gamification-workspace.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const home = (week) => ({ basis: "weekly_v1", available_weeks: [1,2,3,4,5,16], period: { academic_year: "2026-2027", term: 1, week, previous_week: week - 1 },
  me: { user_id: "authenticated-user", ranking_enabled: false, gpa: null, graded_credits: 0, graded_subjects: 0, perfect_gpa: false,
    growth: null, baseline_gpa: null, comparison_gpa: null, comparison_credits: 0, compared_subjects: 0 }, rankings: { gpa: [], growth: [] } });

// Exercise retained workspace hooks and deferred reads. Child game/shop behavior is
// tested separately; their type/key/identity must stay stable across ranking states.
function fixture() {
  const hooks = [], reads = [];
  let cursor = 0, effects = [], tree;
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
      return [hooks[index], (value) => { hooks[index] = typeof value === "function" ? value(hooks[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; if (!(index in hooks)) hooks[index] = { current: initial }; return hooks[index]; },
    useCallback(callback, deps) {
      const index = cursor++;
      if (!same(hooks[index]?.deps, deps)) hooks[index] = { deps, callback };
      return hooks[index].callback;
    },
    useEffect(effect, deps) {
      const index = cursor++, prior = hooks[index];
      if (!same(prior?.deps, deps)) effects.push(() => {
        prior?.cleanup?.(); hooks[index] = { deps, cleanup: effect() };
      });
    },
  };
  const context = createContext({ exports: {}, AbortController, require(name) {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { Fragment: "fragment", jsx: (type, props, key) => ({ type, props, key }), jsxs: (type, props, key) => ({ type, props, key }) };
    if (name === "next/navigation") return { useSearchParams: () => ({ get: () => "quiz" }) };
    if (name === "next/link") return { default: "a" };
    if (name.endsWith("/profile")) return { readAccount: async () => ({ user: { id: "authenticated-user" } }) };
    if (name.endsWith("/errors")) return { dataErrorMessage: (cause) => cause.message, SessionExpiredError: class extends Error {} };
    if (name.endsWith("/data/gamification")) return {
      readGamificationHome: (signal, period) => new Promise((resolve, reject) => reads.push({ signal, period, resolve, reject })),
      setRankingParticipation: async () => home(4),
    };
    if (name === "./quiz-panel") return { QuizPanel: "quiz" };
    if (name === "./shop-panel") return { ShopPanel: "shop" };
    if (name === "./level-progress") return { LevelProgress: "experience" };
    if (name.endsWith("/academic-years")) return { readAcademicYears: async () => [{id:"2026-2027",label:"2026-2027"}] };
    if (name === "./ranking-panels") return { PerfectGpaBadge: "badge", RankingPanels: "rankings" };
    return { Button: "button", Card: "card", Badge: "badge", Input: "input", Select: "select", Field: "field", PageHeader: "header", buttonStyles: () => "" };
  } });
  new Script(code).runInContext(context);
  function render() {
    cursor = 0; effects = []; tree = context.exports.GamificationWorkspace();
    for (const effect of effects) effect();
    return tree;
  }
  function nodes(value) {
    if (!value || typeof value !== "object") return [];
    if (Array.isArray(value)) return value.flatMap(nodes);
    return [value, ...nodes(value.props?.children)];
  }
  return {
    reads, render, find: (type) => nodes(tree).find((node) => node.type === type),
    field: (id) => nodes(tree).find((node) => node.props?.id === id),
    async flush() { render(); await new Promise(setImmediate); render(); },
    select(week) {
      this.field("ranking-week").props.onChange({ target: { value: String(week) } });
      render();
    },
  };
}

test("quiz, shop and XP mount with account identity even if the ranking RPC fails", async () => {
  const ui = fixture(); await ui.flush();
  const original = ui.find("quiz");
  assert.ok(original);
  assert.equal(original.props.userId, "authenticated-user");
  ui.reads[0].reject(new Error("ranking offline")); await ui.flush();
  for (const type of ["quiz", "shop", "experience"]) assert.equal(ui.find(type).props.userId, "authenticated-user");
  assert.equal(ui.find("quiz").key, original.key);
  assert.equal(ui.field("gamification-panel-quiz").props.hidden, false);
  assert.equal(ui.field("gamification-panel-shop").props.hidden, true);
});

test("period reload hides old rankings, ignores late responses and keeps game identity", async () => {
  const ui = fixture(); await ui.flush();
  const quiz = ui.find("quiz");
  ui.select(4);
  assert.equal(ui.reads[0].signal.aborted, true);
  assert.equal(ui.reads[1].period.week, 4);
  assert.equal(ui.find("rankings"), undefined);
  assert.equal(ui.find("quiz").key, quiz.key);
  ui.reads[1].resolve(home(4)); await ui.flush();
  assert.equal(ui.find("rankings").props.period.week, 4);
  ui.reads[0].resolve(home(3)); await ui.flush();
  assert.equal(ui.find("rankings").props.period.week, 4);
  assert.equal(ui.find("quiz").key, quiz.key);
});

test("existing wallet and purchase callbacks keep shop and XP revisions synchronized", async () => {
  const ui = fixture(); await ui.flush();
  ui.find("quiz").props.onWalletChange(); ui.render();
  assert.equal(ui.find("shop").props.walletRevision, 1);
  assert.equal(ui.find("experience").props.revision, 1);
  ui.find("quiz").props.onWalletReady(); ui.render();
  assert.equal(ui.find("experience").props.revision, 2);
  ui.find("shop").props.onPurchaseConfirmed(); ui.render();
  assert.equal(ui.find("experience").props.revision, 3);
});

 test("weeks without complete scores are disabled and opening a period keeps quiz mounted", async () => {
  const ui=fixture(); await ui.flush(); ui.reads[0].resolve(home(3)); await ui.flush();
  const children=ui.field("ranking-week").props.children;
  assert.equal(children.find((node)=>node.props.value===4).props.disabled,false);
  assert.equal(children.find((node)=>node.props.value===6).props.disabled,true);
  const quiz=ui.find("quiz"); ui.field("ranking-term").props.onChange({target:{value:"2"}});ui.render();
  assert.equal(ui.reads.at(-1).period.term,2);
  assert.equal(ui.reads.at(-1).period.week,undefined);
  assert.equal(ui.find("quiz").key,quiz.key);
});

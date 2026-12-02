import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./quiz-panel.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

// Render the existing quiz component with retained hooks and changing server snapshots.
// Browser QA separately checks that the hidden panel still sends real heartbeat calls.
function quizRenderer() {
  const hooks = [];
  let cursor = 0;
  let wallet = { coins: 30, xp: 50 };
  let queued = [];
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
      return [hooks[index], (value) => { hooks[index] = typeof value === "function" ? value(hooks[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: initial };
      return hooks[index];
    },
    useEffect(effect, dependencies) {
      const index = cursor++;
      const previous = hooks[index];
      if (!previous || dependencies.some((value, key) => !Object.is(value, previous.dependencies[key]))) {
        queued.push(() => {
          previous?.cleanup?.();
          hooks[index] = { dependencies, cleanup: effect() };
        });
      }
    },
  };
  const context = createContext({ exports: {}, require(name) {
    if (name === "react") return react;
    if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    if (name === "./use-quiz-state") return { useQuizState: () => ({
      snapshot: { state: { wallet, match: null, online_count: 1 }, version: 1 }, error: "", busy: false, request() {},
    }) };
    if (name === "./quiz-clock") return { roundClock: () => null };
    return { Button: "button", Card: "div", Badge: "span" };
  } });
  new Script(code).runInContext(context);
  return (nextWallet, onWalletChange, onWalletReady) => {
    wallet = nextWallet;
    cursor = 0;
    queued = [];
    context.exports.QuizPanel({ userId: "player", onWalletChange, onWalletReady });
    for (const effect of queued) effect();
  };
}

test("quiz notifies shop once when confirmed coins or XP change, not on each heartbeat", () => {
  const render = quizRenderer();
  let changes = 0;
  const notify = () => changes++;
  render({ coins: 30, xp: 50 }, notify);
  render({ coins: 30, xp: 50 }, notify);
  assert.equal(changes, 0);
  render({ coins: 60, xp: 100 }, notify);
  assert.equal(changes, 1);
  render({ coins: 60, xp: 100 }, notify);
  assert.equal(changes, 1);
  render({ coins: 30, xp: 100 }, notify);
  render({ coins: 30, xp: 150 }, notify);
  assert.equal(changes, 3);
  render({ coins: 30, xp: 150 }, () => changes++);
  assert.equal(changes, 3);
});

test("quiz still renders when no shop callback is provided", () => {
  const render = quizRenderer();
  assert.doesNotThrow(() => {
    render({ coins: 0, xp: 0 });
    render({ coins: 30, xp: 50 });
  });
});

test("first authoritative heartbeat lets experience reread without invalidating the shop", () => {
  const render = quizRenderer();
  let reads = 0;
  let changes = 0;
  const ready = () => reads++;
  const changed = () => changes++;
  render({ coins: 30, xp: 50 }, changed, ready);
  render({ coins: 30, xp: 50 }, changed, ready);
  assert.deepEqual([reads, changes], [1, 0]);
  render({ coins: 60, xp: 100 }, changed, ready);
  assert.deepEqual([reads, changes], [1, 1]);
});

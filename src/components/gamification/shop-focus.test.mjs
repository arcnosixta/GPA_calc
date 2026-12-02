import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, Script } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./shop-panel.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

function confirmation() {
  let frame;
  let refIndex = 0;
  let focus = "dialog";
  const trigger = { disabled: true, isConnected: true, getClientRects: () => [1], focus: () => { focus = "trigger"; } };
  const tab = { selected: true, getAttribute: () => tab.selected ? "true" : "false", focus: () => { focus = "tab"; } };
  const shop = { state: null, ready: true, busy: false, buy() {}, refresh() {} };
  const context = createContext({
    exports: {}, document: { getElementById: () => tab }, requestAnimationFrame: (callback) => { frame = callback; },
    require(name) {
      if (name === "react") return {
        useState: () => [{ id: "frame-mono", title: "Контур", price_coins: 30 }, () => {}],
        useRef: () => ({ current: refIndex++ === 0 ? null : trigger }), useEffect() {},
      };
      if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
      if (name === "./use-shop") return { useShop: () => shop };
      if (name.includes("cosmetics")) return { cosmeticCategories: [] };
      return { Button: "button", Card: "div", buttonStyles: () => "" };
    },
  });
  new Script(code).runInContext(context);
  const tree = context.exports.ShopPanel({ userId: "student", active: true, walletRevision: 0 });
  const dialog = tree.props.children.find((child) => child?.props?.role === "dialog");
  const [buy, cancel] = dialog.props.children[2].props.children;
  return { trigger, tab, buy: buy.props.onClick, cancel: cancel.props.onClick,
    escape: () => dialog.props.onKeyDown({ key: "Escape" }), frame: () => frame?.(), focus: () => focus };
}

test("cancel and Escape restore the product button only after the next render", () => {
  for (const action of ["cancel", "escape"]) {
    const ui = confirmation();
    ui[action]();
    assert.equal(ui.focus(), "dialog");
    ui.trigger.disabled = false;
    ui.frame();
    assert.equal(ui.focus(), "trigger");
  }
});

test("purchase falls back to the shop tab when its trigger is disabled or removed", () => {
  for (const connected of [true, false]) {
    const ui = confirmation();
    ui.buy();
    ui.trigger.isConnected = connected;
    ui.frame();
    assert.equal(ui.focus(), "tab");
  }
});

test("delayed focus does not pull the user back from a different tab", () => {
  const ui = confirmation();
  ui.cancel();
  ui.tab.selected = false;
  ui.trigger.disabled = false;
  ui.frame();
  assert.equal(ui.focus(), "dialog");
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("./quiz-clock.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { serverClock, roundClock } = await import("data:text/javascript;base64," + Buffer.from(outputText).toString("base64"));
const epoch = Date.parse("2026-11-30T12:00:00Z");
const clock = serverClock(new Date(epoch + 200).toISOString(), epoch, epoch + 400);
const match = { status: "active", round_starts_at: new Date(epoch + 3000).toISOString(), round_ends_at: new Date(epoch + 23000).toISOString() };

test("network delay bounds are conservative for both start and deadline", () => {
  assert.deepEqual(clock, { earliestOffset: -200, latestOffset: 200 });
  assert.equal(roundClock(match, clock, epoch + 3000).canAnswer, false);
  assert.equal(roundClock(match, clock, epoch + 3200).canAnswer, true);
  assert.equal(roundClock(match, clock, epoch + 22800).canAnswer, false);
});
test("the pre-round interval counts down without accepting an answer", () => {
  const result = roundClock(match, clock, epoch + 400);
  assert.equal(result.startsIn, 3);
  assert.equal(result.canAnswer, false);
});
test("expired or missing times and inactive matches cannot accept answers", () => {
  assert.equal(roundClock(match, clock, epoch + 24000).remaining, 0);
  assert.equal(roundClock({ ...match, status: "finished" }, clock, epoch + 5000).canAnswer, false);
  assert.equal(roundClock({ ...match, round_ends_at: null }, clock, epoch + 5000).canAnswer, false);
});

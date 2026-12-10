import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { browser } from "./browser-test-runtime.mjs";

const { calculateLevel } = browser().loadProject(fileURLToPath(new URL("./experience-level.ts", import.meta.url)));

test("levels require 500 XP first and a rounded-up 25% greater cost thereafter", () => {
  assert.deepEqual([0,499,500,1124,1125,1906,1907].map((xp) => calculateLevel(xp).level), [0,0,1,1,2,2,3]);
  assert.equal(calculateLevel(500).requiredForNextLevel,625);
  assert.equal(calculateLevel(1125).requiredForNextLevel,782);
  assert.equal(calculateLevel(1907).requiredForNextLevel,978);
  assert.equal(calculateLevel(800).earnedInLevel,300);
});

test("invalid XP gives an empty first progress bar and a large balance stays finite", () => {
  for (const xp of [-1,NaN,Infinity,1.5]) assert.equal(calculateLevel(xp).earnedInLevel,0);
  const large=calculateLevel(Number.MAX_SAFE_INTEGER);
  assert.ok(large.level>0 && Number.isFinite(large.requiredForNextLevel));
  assert.ok(large.progress>=0 && large.progress<1);
});

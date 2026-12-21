import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  bisect,
  FIRMWARE_HISTORY,
  filterDelayMs,
  PROPOSED_FIX,
  parseRequirement,
  runTrials,
  versionByName,
} from "../src/brake-bench.js";
import { brakeReset, brakeUpdate } from "../src/brake-logic.js";

// Vectors printed by the firmware's own C++ brake logic (sketch.ino).
type Vector = { window: number; steps: [number, number, number][] };
const vectors = JSON.parse(
  readFileSync(
    resolve(
      dirname(fileURLToPath(import.meta.url)),
      "../../test/brake-vectors.json",
    ),
    "utf8",
  ),
) as Vector[];

test("brake logic matches the firmware's C++ output bit for bit", () => {
  assert.equal(vectors.length, 9);
  for (const vector of vectors) {
    const state = brakeReset();
    const config = { stopCm: 30, resumeCm: 45, window: vector.window };
    vector.steps.forEach(([raw, braking, filtered], index) => {
      const out = brakeUpdate(state, config, raw);
      assert.equal(
        out.braking,
        braking === 1,
        `window ${vector.window} step ${index}`,
      );
      assert.equal(
        out.filtered,
        Math.fround(filtered),
        `window ${vector.window} step ${index}`,
      );
    });
  }
});

test("v1.3.0 meets a 200 ms budget, v1.6.0 does not, the fix does", () => {
  const good = runTrials(versionByName("1.3.0")!, 200);
  const bad = runTrials(versionByName("1.6.0")!, 200);
  const fixed = runTrials(PROPOSED_FIX, 200);
  assert.equal(good.misses, 0);
  assert.ok(good.falseBrakes > 0, "no filter: false readings trigger brakes");
  assert.ok(bad.misses > 10, `v1.6.0 misses ${bad.misses}`);
  assert.ok(bad.falseBrakes <= 2);
  assert.equal(fixed.misses, 0);
  assert.ok(
    fixed.falseBrakes * 10 < good.falseBrakes,
    "the fix still ignores most false readings",
  );
  assert.ok(fixed.latencyMax < 200);
});

test("trials are reproducible", () => {
  assert.deepEqual(
    runTrials(versionByName("1.6.0")!, 200),
    runTrials(versionByName("1.6.0")!, 200),
  );
});

test("bisect finds v1.4.0 as the first bad version", () => {
  const result = bisect(FIRMWARE_HISTORY, 200);
  assert.ok(result);
  assert.equal(result.lastGood.version, "1.3.0");
  assert.equal(result.firstBad.version, "1.4.0");
  assert.ok(result.steps.length <= 3);
});

test("filter delay of a 7-reading median at 60 ms is 180 ms", () => {
  assert.equal(filterDelayMs(versionByName("1.4.0")!), 180);
  assert.equal(filterDelayMs(PROPOSED_FIX), 60);
});

test("parses the requirement and field version from the ticket", () => {
  assert.deepEqual(
    parseRequirement(
      "Robot must brake within 150 ms. Firmware in the field: v1.5.0.",
    ),
    { budgetMs: 150, fieldVersion: "1.5.0" },
  );
  assert.deepEqual(parseRequirement("it crashes"), {
    budgetMs: 200,
    fieldVersion: "1.6.0",
  });
});

// Simulated test bench for the collision brake. It drives the same brake
// logic as the firmware (brake-logic.ts) with synthetic ultrasonic readings:
// a cruise with occasional spurious short echoes, then an obstacle that appears
// at a random moment between two samples. Everything is seeded, so a given
// firmware version always produces the same report.

import { type BrakeConfig, brakeReset, brakeUpdate } from "./brake-logic.js";

export type FirmwareVersion = {
  version: string;
  window: number;
  periodMs: number;
  change: string;
  // Words of the Jira ticket that asked for this change, used in a JQL search.
  ticketSearch?: string;
};

// The firmware history the bench knows about, oldest first.
export const FIRMWARE_HISTORY: FirmwareVersion[] = [
  {
    version: "1.0.0",
    window: 1,
    periodMs: 100,
    change: "First brake controller",
  },
  {
    version: "1.1.0",
    window: 1,
    periodMs: 60,
    change: "Faster sampling (60 ms)",
  },
  {
    version: "1.2.0",
    window: 1,
    periodMs: 60,
    change: "Resume hysteresis at 45 cm",
  },
  {
    version: "1.3.0",
    window: 1,
    periodMs: 60,
    change: "JSON event log over serial",
  },
  {
    version: "1.4.0",
    window: 7,
    periodMs: 60,
    change: "Median filter (7 readings) to ignore false ultrasonic readings",
    ticketSearch: "median filter",
  },
  { version: "1.5.0", window: 7, periodMs: 60, change: "Brake LED indicator" },
  {
    version: "1.6.0",
    window: 7,
    periodMs: 60,
    change: "Servo pulse calibration",
  },
];

export const PROPOSED_FIX: FirmwareVersion = {
  version: "1.6.1",
  window: 3,
  periodMs: 60,
  change:
    "Median filter of 3 readings: still ignores a single false reading, waits one sample instead of three",
};

export const STOP_CM = 30;
export const RESUME_CM = 45;

export type TrialSummary = {
  version: string;
  trials: number;
  misses: number;
  falseBrakes: number;
  latencyP50: number;
  latencyMax: number;
  budgetMs: number;
  passed: boolean;
};

// Small deterministic PRNG (mulberry32).
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function seedFor(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function gaussian(random: () => number): number {
  const u = Math.max(random(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
}

const CRUISE_MS = 3000;
const CRUISE_CM = 200;
const OBSTACLE_CM = 20;
const SPIKE_PROBABILITY = 0.03; // crosstalk: a lone short echo
const SPIKE_CM = 12;
const NOISE_CM = 1;
// Time for a 20 cm echo to come back (~1.2 ms) plus loop overhead.
const ECHO_MS = 1.2;

export function runTrials(
  firmware: FirmwareVersion,
  budgetMs: number,
  trials = 50,
): TrialSummary {
  const random = rng(seedFor(`${firmware.version}/${budgetMs}/${trials}`));
  const config: BrakeConfig = {
    stopCm: STOP_CM,
    resumeCm: RESUME_CM,
    window: firmware.window,
  };
  const latencies: number[] = [];
  let falseBrakes = 0;
  for (let trial = 0; trial < trials; trial++) {
    const state = brakeReset();
    let t = 0;
    // Cruise: nothing ahead, but the sensor sometimes reports a short echo.
    while (t < CRUISE_MS) {
      const spike = random() < SPIKE_PROBABILITY;
      const reading = spike
        ? SPIKE_CM
        : CRUISE_CM + gaussian(random) * NOISE_CM;
      const before = state.braking;
      const { braking } = brakeUpdate(state, config, reading);
      if (!before && braking) falseBrakes++;
      t += firmware.periodMs;
    }
    // Let a false brake release before the obstacle shows up.
    while (state.braking) {
      brakeUpdate(state, config, CRUISE_CM);
      t += firmware.periodMs;
    }
    // The obstacle appears somewhere between the last sample and the next one.
    const appearsAt = t - firmware.periodMs + random() * firmware.periodMs;
    let braking = false;
    while (!braking) {
      const reading = OBSTACLE_CM + gaussian(random) * NOISE_CM;
      braking = brakeUpdate(state, config, reading).braking;
      if (!braking) t += firmware.periodMs;
    }
    latencies.push(t - appearsAt + ECHO_MS);
  }
  latencies.sort((a, b) => a - b);
  const misses = latencies.filter((latency) => latency > budgetMs).length;
  return {
    version: firmware.version,
    trials,
    misses,
    falseBrakes,
    latencyP50: Math.round(latencies[Math.floor(trials / 2)] ?? 0),
    latencyMax: Math.round(latencies[trials - 1] ?? 0),
    budgetMs,
    passed: misses === 0,
  };
}

export type BisectStep = { firmware: FirmwareVersion; summary: TrialSummary };

export type BisectResult = {
  steps: BisectStep[];
  lastGood: FirmwareVersion;
  firstBad: FirmwareVersion;
};

// git bisect over the firmware history: the first version is assumed good and
// the last one is known bad. Each tested version runs the full trial set.
export function bisect(
  history: FirmwareVersion[],
  budgetMs: number,
  trials = 50,
  onStep: (step: BisectStep) => void = () => {},
): BisectResult | undefined {
  let good = 0;
  let bad = history.length - 1;
  const steps: BisectStep[] = [];
  while (bad - good > 1) {
    const middle = Math.floor((good + bad) / 2);
    const firmware = history[middle] as FirmwareVersion;
    const summary = runTrials(firmware, budgetMs, trials);
    const step = { firmware, summary };
    steps.push(step);
    onStep(step);
    if (summary.passed) good = middle;
    else bad = middle;
  }
  const lastGood = history[good];
  const firstBad = history[bad];
  if (!lastGood || !firstBad) return undefined;
  return { steps, lastGood, firstBad };
}

// Worst-case delay the median filter adds: a window of n needs ceil(n/2)
// readings below the threshold, so it waits ceil(n/2)-1 extra samples.
export function filterDelayMs(firmware: FirmwareVersion): number {
  return (Math.ceil(firmware.window / 2) - 1) * firmware.periodMs;
}

export function versionByName(name: string): FirmwareVersion | undefined {
  return [...FIRMWARE_HISTORY, PROPOSED_FIX].find((v) => v.version === name);
}

export function parseRequirement(text: string): {
  budgetMs: number;
  fieldVersion: string;
} {
  const ms = /(\d{2,4})\s*ms\b/i.exec(text);
  const version = /\bv?(\d+\.\d+\.\d+)\b/.exec(text);
  const known = version && versionByName(version[1] as string);
  return {
    budgetMs: ms ? Number(ms[1]) : 200,
    fieldVersion: known
      ? (version[1] as string)
      : (FIRMWARE_HISTORY[FIRMWARE_HISTORY.length - 1] as FirmwareVersion)
          .version,
  };
}

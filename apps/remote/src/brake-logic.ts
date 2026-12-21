// Port of the brake logic in the ESP32 firmware (sketch.ino, the section
// between the ===== lines). Float32 arithmetic is emulated with Math.fround so
// results match the C++ build bit for bit; test/brake-logic.test.ts checks this
// against vectors produced by the C++ code.

export const MAX_WINDOW = 9;

export type BrakeConfig = {
  stopCm: number;
  resumeCm: number;
  window: number;
};

export type BrakeState = {
  buf: number[];
  count: number;
  head: number;
  braking: boolean;
};

const f = Math.fround;

export function medianOf(values: readonly number[], n: number): number {
  const tmp = values.slice(0, n).map(f);
  for (let i = 1; i < n; i++) {
    const x = tmp[i] as number;
    let j = i - 1;
    while (j >= 0 && (tmp[j] as number) > x) {
      tmp[j + 1] = tmp[j] as number;
      j--;
    }
    tmp[j + 1] = x;
  }
  return n % 2
    ? (tmp[Math.floor(n / 2)] as number)
    : f(f(0.5) * f((tmp[n / 2 - 1] as number) + (tmp[n / 2] as number)));
}

export function brakeReset(): BrakeState {
  return {
    buf: new Array<number>(MAX_WINDOW).fill(0),
    count: 0,
    head: 0,
    braking: false,
  };
}

export function brakeUpdate(
  s: BrakeState,
  c: BrakeConfig,
  rawCm: number,
): { braking: boolean; filtered: number } {
  if (c.window < 1 || c.window > MAX_WINDOW)
    throw new RangeError(`window must be 1..${MAX_WINDOW}`);
  s.buf[s.head] = f(rawCm);
  s.head = (s.head + 1) % c.window;
  if (s.count < c.window) s.count++;
  const filtered = medianOf(s.buf, s.count);
  if (!s.braking && filtered <= f(c.stopCm)) s.braking = true;
  else if (s.braking && filtered >= f(c.resumeCm)) s.braking = false;
  return { braking: s.braking, filtered };
}

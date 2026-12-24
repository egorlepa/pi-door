import { expect, test } from "bun:test";
import { glideRest } from "../motion";

test("glideRest closes the distance without overshoot and ends at zero", () => {
  let rest = 36;
  let frames = 0;
  while (rest > 0) {
    const next = glideRest(rest, 1000 / 60);
    expect(next).toBeLessThan(rest);
    expect(next).toBeGreaterThanOrEqual(0);
    rest = next;
    frames++;
  }
  expect(frames * (1000 / 60)).toBeLessThan(400);
});

test("glideRest does not depend on the frame rate and ignores clock skew", () => {
  expect(glideRest(glideRest(100, 8), 8)).toBeCloseTo(glideRest(100, 16), 6);
  expect(glideRest(36, -5)).toBe(36);
});

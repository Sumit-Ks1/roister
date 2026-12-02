import { describe, expect, it } from "vitest";
import { copyValue } from "../src/pipeline/import.js";

describe("copyValue (COPY text format)", () => {
  it.each([
    [null, "\\N"],
    ["plain", "plain"],
    ["a\tb", "a\\tb"],
    ["x\\y", "x\\\\y"],
    ["l1\nl2\r", "l1\\nl2\\r"],
    ["n\u0000ul", "nul"],
    ["\\N", "\\\\N"],
    [42, "42"],
  ])("%j → %j", (input, expected) => {
    expect(copyValue(input)).toBe(expected);
  });
});

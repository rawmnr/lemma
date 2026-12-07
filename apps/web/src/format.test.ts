import { describe, expect, it } from "vitest";
import { formatDate, plural, resultText } from "./format";

describe("plural", () => {
  it("keeps singular for one", () => {
    expect(plural(1, "run")).toBe("1 run");
  });
  it("adds s for many", () => {
    expect(plural(3, "run")).toBe("3 runs");
  });
});

describe("formatDate", () => {
  it("renders a valid ISO timestamp", () => {
    expect(formatDate("2026-12-07T10:00:00Z")).toMatch(/\d{4}/);
  });
  it("returns a placeholder when absent", () => {
    expect(formatDate(undefined)).toBe("—");
  });
  it("returns the raw value when not parseable", () => {
    expect(formatDate("nope")).toBe("nope");
  });
});

describe("resultText", () => {
  it("extracts text from an object result", () => {
    expect(resultText({ text: "hello" })).toBe("hello");
  });
  it("passes through a string result", () => {
    expect(resultText("plain")).toBe("plain");
  });
  it("returns empty string for object without text or undefined", () => {
    expect(resultText({})).toBe("");
    expect(resultText(undefined)).toBe("");
  });
});

import { afterEach, describe, expect, it } from "vitest";
import {
  beginMemorySWRSession,
  deleteMemorySWR,
  purgeMemorySWR,
  readMemorySWR,
  writeMemorySWR,
} from "./queryCache";

afterEach(() => purgeMemorySWR(0));

describe("session-scoped memory SWR", () => {
  it("isolates keys and rejects late writes after synchronous purge", () => {
    purgeMemorySWR(3);
    expect(writeMemorySWR(3, "atlas:domain:a", { name: "A" })).toBe(true);
    expect(readMemorySWR(3, "atlas:domain:b")).toBeUndefined();

    purgeMemorySWR(4);

    expect(readMemorySWR(3, "atlas:domain:a")).toBeUndefined();
    expect(writeMemorySWR(3, "atlas:domain:a", { name: "stale" })).toBe(false);
    expect(readMemorySWR(4, "atlas:domain:a")).toBeUndefined();
  });

  it("does not reuse an epoch after the auth provider is replaced", () => {
    const prior = beginMemorySWRSession();
    writeMemorySWR(prior, "library:published", ["prior"]);

    const next = beginMemorySWRSession();

    expect(next).not.toBe(prior);
    expect(writeMemorySWR(prior, "library:published", ["late"])).toBe(false);
    expect(readMemorySWR(next, "library:published")).toBeUndefined();
  });

  it("evicts the oldest entry while keeping recent entries", () => {
    purgeMemorySWR(9);
    for (let index = 0; index < 100; index += 1) {
      writeMemorySWR(9, `search:${index}`, index);
    }

    writeMemorySWR(9, "search:100", 100);

    expect(readMemorySWR(9, "search:0")).toBeUndefined();
    expect(readMemorySWR(9, "search:99")).toBe(99);
    expect(readMemorySWR(9, "search:100")).toBe(100);
  });

  it("refreshes recency when entries are read or rewritten", () => {
    purgeMemorySWR(10);
    for (let index = 0; index < 100; index += 1) {
      writeMemorySWR(10, `search:${index}`, index);
    }

    expect(readMemorySWR(10, "search:0")).toBe(0);
    expect(writeMemorySWR(10, "search:1", "refreshed")).toBe(true);
    writeMemorySWR(10, "search:100", 100);

    expect(readMemorySWR(10, "search:0")).toBe(0);
    expect(readMemorySWR(10, "search:1")).toBe("refreshed");
    expect(readMemorySWR(10, "search:2")).toBeUndefined();
    expect(readMemorySWR(10, "search:100")).toBe(100);
  });

  it("replaces denied stale data without affecting another key", () => {
    purgeMemorySWR(8);
    writeMemorySWR(8, "atlas:domain:a", { name: "A" });
    writeMemorySWR(8, "atlas:domain:b", { name: "B" });

    deleteMemorySWR(8, "atlas:domain:a");

    expect(readMemorySWR(8, "atlas:domain:a")).toBeUndefined();
    expect(readMemorySWR(8, "atlas:domain:b")).toEqual({ name: "B" });
  });
});

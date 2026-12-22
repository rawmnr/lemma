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

  it("replaces denied stale data without affecting another key", () => {
    purgeMemorySWR(8);
    writeMemorySWR(8, "atlas:domain:a", { name: "A" });
    writeMemorySWR(8, "atlas:domain:b", { name: "B" });

    deleteMemorySWR(8, "atlas:domain:a");

    expect(readMemorySWR(8, "atlas:domain:a")).toBeUndefined();
    expect(readMemorySWR(8, "atlas:domain:b")).toEqual({ name: "B" });
  });
});

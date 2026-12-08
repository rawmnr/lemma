import { describe, expect, it } from "vitest";
import { BOOX_VIEWPORT, layoutId } from "./readerLayout";

describe("reader layout identity", () => {
  it("keeps viewport profiles in different layouts for the same revision", () => {
    const otherProfile = {
      ...BOOX_VIEWPORT,
      id: "boox-go103-v2",
      width: BOOX_VIEWPORT.width - 1,
    };
    expect(layoutId("revision-1", otherProfile)).not.toBe(
      layoutId("revision-1", BOOX_VIEWPORT),
    );
  });

  it("keeps renderer versions and revisions in the layout address", () => {
    expect(layoutId("revision-2", BOOX_VIEWPORT)).not.toBe(
      layoutId("revision-1", BOOX_VIEWPORT),
    );
    expect(
      layoutId("revision-1", {
        ...BOOX_VIEWPORT,
        height: BOOX_VIEWPORT.height - 1,
      }),
    ).not.toBe(layoutId("revision-1", BOOX_VIEWPORT));
  });
});

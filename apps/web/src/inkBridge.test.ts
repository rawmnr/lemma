import { afterEach, describe, expect, it } from "vitest";
import {
  decodeOut,
  inkBridgeAvailable,
  onInkOut,
  pageMessage,
  resolveSelection,
  sendClear,
  sendHello,
  sendLeave,
  sendLogout,
  sendPage,
  requestOutbox,
  sendCommitted,
  sendOutboxStash,
  sendRestore,
  sendSynced,
  MAX_NATIVE_ANNOTATIONS,
  inkScopeToken,
  type LemmaInkPort,
} from "./inkBridge";

interface FakePort extends LemmaInkPort {
  posted: string[];
  emit(data: unknown): void;
}

function fakePort(): FakePort {
  const posted: string[] = [];
  const listeners = new Set<(event: MessageEvent) => void>();
  return {
    posted,
    postMessage(message: string) {
      posted.push(message);
    },
    addEventListener(
      _type: "message",
      listener: (event: MessageEvent) => void,
    ) {
      listeners.add(listener);
    },
    removeEventListener(
      _type: "message",
      listener: (event: MessageEvent) => void,
    ) {
      listeners.delete(listener);
    },
    emit(data: unknown) {
      for (const listener of [...listeners]) listener({ data } as MessageEvent);
    },
  };
}

function installWindow(port?: LemmaInkPort): void {
  (globalThis as unknown as Record<string, unknown>)["window"] = port
    ? { lemmaInk: port }
    : {};
}

afterEach(() => {
  delete (globalThis as unknown as Record<string, unknown>)["window"];
});

describe("inkBridge availability", () => {
  it("is unavailable without the injected port (desktop browser)", () => {
    expect(inkBridgeAvailable()).toBe(false);
    // all senders are safe no-ops
    sendHello("u1", "d1", "r1");
    sendPage({
      layoutId: "l",
      pageId: "p",
      viewportW: 676,
      viewportH: 962,
      pageRect: [0, 0, 676, 962],
      scrollX: 0,
      scrollY: 0,
      blocks: [],
    });
    sendLeave();
    sendLogout();
  });

  it("posts typed envelopes through the injected port", () => {
    const port = fakePort();
    installWindow(port);
    expect(inkBridgeAvailable()).toBe(true);
    sendHello("u1", "d1", "r1");
    sendLeave();
    sendClear();
    sendLogout();
    sendLogout("u1");
    expect(port.posted.map((raw) => JSON.parse(raw))).toEqual([
      {
        v: 1,
        type: "hello",
        accountId: "u1",
        documentId: "d1",
        revisionId: "r1",
      },
      { v: 1, type: "leave" },
      { v: 1, type: "clear" },
      { v: 1, type: "logout" },
      { v: 1, type: "logout", accountId: "u1" },
    ]);
  });
});

describe("pageMessage validation", () => {
  const base = {
    layoutId: "rev1/scientific-v1/boox/676x962+45/abcd",
    pageId: "rev1/page-1",
    viewportW: 676,
    viewportH: 962,
    pageRect: [45, 10, 721, 972] as [number, number, number, number],
    scrollX: 0,
    scrollY: 240,
    blocks: [
      {
        id: "b1",
        text: "hello",
        box: [0.1, 0.2, 0.5, 0.4] as [number, number, number, number],
      },
    ],
  };

  it("builds a normalized page envelope", () => {
    const msg = pageMessage(base);
    expect(msg.type).toBe("page");
    expect(msg.page).toEqual([45, 10, 721, 972]);
    expect(msg.scrollY).toBe(240);
    expect(msg.blocks[0]).toEqual({
      id: "b1",
      text: "hello",
      box: [0.1, 0.2, 0.5, 0.4],
    });
  });

  it("rejects degenerate or non-normalized geometry", () => {
    expect(() => pageMessage({ ...base, viewportW: 0 })).toThrow();
    expect(() =>
      pageMessage({
        ...base,
        pageRect: [10, 10, 5, 20] as [number, number, number, number],
      }),
    ).toThrow();
    expect(() =>
      pageMessage({
        ...base,
        blocks: [
          {
            id: "b",
            text: "",
            box: [0.5, 0.1, 0.4, 0.2] as [number, number, number, number],
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      pageMessage({
        ...base,
        blocks: [
          {
            id: "b",
            text: "",
            box: [0.0, 0.1, 0.4, 1.5] as [number, number, number, number],
          },
        ],
      }),
    ).toThrow();
    expect(() => pageMessage({ ...base, layoutId: "" })).toThrow();
    expect(() =>
      pageMessage({
        ...base,
        blocks: Array.from({ length: 513 }, (_, i) => ({
          id: `b${i}`,
          text: "",
          box: [0, 0, 0.1, 0.1] as [number, number, number, number],
        })),
      }),
    ).toThrow();
  });

  it("truncates long block text", () => {
    const msg = pageMessage({
      ...base,
      blocks: [
        {
          id: "b",
          text: "x".repeat(500),
          box: [0, 0, 0.1, 0.1] as [number, number, number, number],
        },
      ],
    });
    expect(msg.blocks[0]!.text.length).toBe(200);
  });
});

describe("decodeOut", () => {
  it("decodes native envelopes and rejects anything else", () => {
    expect(
      decodeOut(
        JSON.stringify({
          v: 1,
          type: "selection",
          blocks: ["a", "b"],
          strokes: 2,
        }),
      ),
    ).toEqual({
      v: 1,
      type: "selection",
      blocks: ["a", "b"],
      strokes: 2,
    });
    expect(
      decodeOut(
        JSON.stringify({
          v: 1,
          type: "inkState",
          enabled: false,
          reason: null,
        }),
      ),
    ).toEqual({
      v: 1,
      type: "inkState",
      enabled: false,
      reason: null,
    });
    expect(
      decodeOut(
        JSON.stringify({ v: 2, type: "selection", blocks: [], strokes: 0 }),
      ),
    ).toBeNull();
    expect(
      decodeOut(JSON.stringify({ v: 1, type: "eval", code: "1" })),
    ).toBeNull();
    expect(
      decodeOut(
        JSON.stringify({ v: 1, type: "selection", blocks: [1], strokes: 0 }),
      ),
    ).toBeNull();
    expect(decodeOut("not json")).toBeNull();
    expect(decodeOut(42)).toBeNull();
  });

  it("delivers native messages to subscribers only while subscribed", () => {
    const port = fakePort();
    installWindow(port);
    const seen: unknown[] = [];
    const off = onInkOut((message) => seen.push(message));
    port.emit(JSON.stringify({ v: 1, type: "pageAccepted", page: "p1" }));
    port.emit(JSON.stringify({ v: 1, type: "bogus" }));
    off();
    port.emit(JSON.stringify({ v: 1, type: "pageAccepted", page: "p2" }));
    expect(seen).toEqual([{ v: 1, type: "pageAccepted", page: "p1" }]);
  });
});

describe("inkScopeToken", () => {
  it("mirrors the native page-identity sanitizer", () => {
    // Native InkGeometry.pageKeyComponent output for the real reader layout ids.
    expect(
      inkScopeToken(
        "rev1/scientific-v1/boox-go103-v1/676x962+45/abcd1234",
        128,
      ),
    ).toBe("rev1-scientific-v1-boox-go103-v1-676x962-45-abcd1234");
    expect(inkScopeToken("Page 1")).toBe("page-1");
    expect(inkScopeToken("--trim--")).toBe("trim");
    expect(inkScopeToken("")).toBeNull();
    expect(inkScopeToken("///")).toBeNull();
    expect(inkScopeToken("abcdef", 3)).toBe("abc");
  });
});

describe("annotation envelopes (P1.2-D1)", () => {
  const payload = {
    version: 1,
    anchor: { kind: "page" },
    strokes: [{ id: "s1", tool: "pen", samples: [[0.1, 0.2, 0, 0.5]] }],
    createdAtMs: 1,
    updatedAtMs: 2,
  };

  it("posts a bounded restore envelope for one exact page identity", () => {
    const port = fakePort();
    installWindow(port);
    sendRestore({
      documentId: "11111111-1111-4111-8111-111111111111",
      revisionId: "22222222-2222-4222-8222-222222222222",
      layoutId: "layout-a",
      pageId: "page-1",
      annotations: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", payload }],
      transfer: "transfer-1",
      index: 1,
      of: 1,
      last: true,
    });
    const messages = port.posted.map((raw) => JSON.parse(raw) as unknown);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      v: 1,
      type: "restore",
      layoutId: "layout-a",
      pageId: "page-1",
      annotations: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", payload }],
      transfer: "transfer-1",
      index: 1,
      of: 1,
      last: true,
    });
  });

  it("refuses a restore chunk whose position or transfer is wrong", () => {
    const port = fakePort();
    installWindow(port);
    const base = {
      documentId: "d",
      revisionId: "r",
      layoutId: "layout-a",
      pageId: "page-1",
      annotations: [],
      transfer: "transfer-1",
      last: false,
    };
    expect(() =>
      sendRestore({ ...base, transfer: "", index: 1, of: 1 }),
    ).toThrow(/transfer/);
    expect(() => sendRestore({ ...base, index: 0, of: 2 })).toThrow(/position/);
    expect(() => sendRestore({ ...base, index: 3, of: 2 })).toThrow(/position/);
    // `last` must agree with the position: an incomplete transfer is never final.
    expect(() => sendRestore({ ...base, index: 1, of: 2, last: true })).toThrow(
      /position|disagree/,
    );
    expect(() =>
      sendRestore({ ...base, index: 2, of: 2, last: false }),
    ).toThrow(/disagree/);
    expect(port.posted).toEqual([]);
  });

  it("posts an empty final chunk, so a page with no annotations can be cleared", () => {
    const port = fakePort();
    installWindow(port);
    sendRestore({
      documentId: "d",
      revisionId: "r",
      layoutId: "layout-a",
      pageId: "page-1",
      annotations: [],
      transfer: "transfer-empty",
      index: 1,
      of: 1,
      last: true,
    });
    const [message] = port.posted.map(
      (raw) => JSON.parse(raw) as { annotations: unknown[] },
    );
    expect(message?.annotations).toEqual([]);
  });

  it("reports the local handoff and the server commitment differently", () => {
    const port = fakePort();
    installWindow(port);
    const scope = {
      accountId: "acct-a",
      documentId: "d",
      revisionId: "r",
      layoutId: "layout-a",
      pageId: "page-1",
    };
    sendSynced({ ...scope, emitSeq: 2 });
    sendCommitted({ ...scope, emitSeq: 2 });
    // A committed envelope for an impossible sequence is never posted.
    sendCommitted({ ...scope, emitSeq: 0 });
    const messages = port.posted.map(
      (raw) => JSON.parse(raw) as { type: string; accountId: string },
    );
    expect(messages.map((message) => message.type)).toEqual([
      "synced",
      "committed",
    ]);
    expect(messages.every((message) => message.accountId === "acct-a")).toBe(
      true,
    );
  });

  it("mirrors the outbox and asks for it back", () => {
    const port = fakePort();
    installWindow(port);
    sendOutboxStash({
      accountId: "acct-a",
      json: '{"version":1,"records":[]}',
    });
    requestOutbox("acct-a");
    const messages = port.posted.map(
      (raw) => JSON.parse(raw) as { type: string },
    );
    expect(messages.map((message) => message.type)).toEqual([
      "outboxStash",
      "outboxRequest",
    ]);
  });

  it("decodes the restore verdict and the mirrored outbox", () => {
    const port = fakePort();
    installWindow(port);
    const seen: unknown[] = [];
    const off = onInkOut((message) => seen.push(message));
    port.emit(
      JSON.stringify({
        v: 1,
        type: "restored",
        documentId: "d",
        revisionId: "r",
        layoutId: "layout-a",
        pageId: "page-1",
        transfer: "transfer-1",
        accepted: false,
        reason: "dirty page",
      }),
    );
    port.emit(
      JSON.stringify({
        v: 1,
        type: "outbox",
        json: '{"version":1,"records":[]}',
      }),
    );
    port.emit(JSON.stringify({ v: 1, type: "outboxStashed", ok: true }));
    // Unknown shapes are dropped rather than trusted.
    port.emit(JSON.stringify({ v: 1, type: "restored", documentId: "d" }));
    port.emit(JSON.stringify({ v: 1, type: "outbox", json: 7 }));
    off();
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({
      type: "restored",
      accepted: false,
      transfer: "transfer-1",
    });
    expect(seen[1]).toMatchObject({ type: "outbox" });
    expect(seen[2]).toMatchObject({ type: "outboxStashed", ok: true });
  });

  it("refuses an invalid restore chunk instead of silently dropping it", () => {
    const port = fakePort();
    installWindow(port);
    expect(() =>
      sendRestore({
        documentId: "d",
        revisionId: "r",
        layoutId: "layout-a",
        pageId: "page-1",
        annotations: [{ id: "", payload: null }],
        transfer: "transfer-1",
        index: 1,
        of: 1,
        last: true,
      }),
    ).toThrow(/without an id/);
    expect(port.posted).toEqual([]);
  });

  it("accepts a native annotations snapshot and bounds its size", () => {
    const port = fakePort();
    installWindow(port);
    const seen: unknown[] = [];
    const off = onInkOut((message) => seen.push(message));
    port.emit(
      JSON.stringify({
        v: 1,
        type: "annotations",
        documentId: "d",
        revisionId: "r",
        layoutId: "layout-a",
        pageId: "page-1",
        complete: true,
        emitSeq: 3,
        annotations: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", payload }],
      }),
    );
    expect(decodeOut(port.posted[0] ?? null)).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      type: "annotations",
      pageId: "page-1",
      annotations: [{ id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
    });

    // Oversized or malformed envelopes are dropped, never partially applied.
    port.emit(
      JSON.stringify({
        v: 1,
        type: "annotations",
        documentId: "d",
        revisionId: "r",
        layoutId: "layout-a",
        pageId: "page-1",
        annotations: Array.from({ length: MAX_NATIVE_ANNOTATIONS + 1 }, () => ({
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload,
        })),
      }),
    );
    port.emit(
      JSON.stringify({
        v: 1,
        type: "annotations",
        documentId: "d",
        revisionId: "r",
        layoutId: "layout-a",
        pageId: "page-1",
        complete: true,
        emitSeq: 5,
        annotations: [{ id: "x", payload: null }],
      }),
    );
    off();
    expect(seen).toHaveLength(1);
  });
});

describe("resolveSelection", () => {
  const valid = new Set(["a", "b", "c"]);

  it("single match opens Ask directly", () => {
    expect(resolveSelection(["a"], valid)).toEqual({
      kind: "single",
      blockId: "a",
    });
  });

  it("multiple matches are explicit ambiguity", () => {
    expect(resolveSelection(["c", "a"], valid)).toEqual({
      kind: "ambiguous",
      blockIds: ["c", "a"],
    });
  });

  it("unknown block ids are dropped; none left means no match", () => {
    expect(resolveSelection(["zzz"], valid)).toEqual({ kind: "none" });
    expect(resolveSelection(["zzz", "a"], valid)).toEqual({
      kind: "single",
      blockId: "a",
    });
    expect(resolveSelection([], valid)).toEqual({ kind: "none" });
  });
});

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
  sendSelectionMode,
  sendSyncResponse,
  sendSyncRetry,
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
    sendHello("u1", "d1", "r1", true);
    sendLeave();
    sendClear();
    sendLogout();
    sendLogout("u1");
    sendSyncResponse("req-1", true, '{"acks":[]}');
    sendSyncResponse("req-2", false);
    sendSyncRetry();
    sendSelectionMode(true);
    sendSelectionMode(false);
    expect(port.posted.map((raw) => JSON.parse(raw))).toEqual([
      {
        v: 1,
        type: "hello",
        accountId: "u1",
        documentId: "d1",
        revisionId: "r1",
        syncEnabled: false,
      },
      {
        v: 1,
        type: "hello",
        accountId: "u1",
        documentId: "d1",
        revisionId: "r1",
        syncEnabled: true,
      },
      { v: 1, type: "leave" },
      { v: 1, type: "clear" },
      { v: 1, type: "logout" },
      { v: 1, type: "logout", accountId: "u1" },
      {
        v: 1,
        type: "syncResponse",
        reqId: "req-1",
        ok: true,
        body: '{"acks":[]}',
      },
      { v: 1, type: "syncResponse", reqId: "req-2", ok: false, body: null },
      { v: 1, type: "syncRetry" },
      { v: 1, type: "selectionMode", active: true },
      { v: 1, type: "selectionMode", active: false },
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

  it("decodes the native sync transport envelopes and rejects malformed ones", () => {
    expect(
      decodeOut(
        JSON.stringify({
          v: 1,
          type: "syncRequest",
          reqId: "r1",
          kind: "submitOps",
          body: '{"ops":[]}',
        }),
      ),
    ).toEqual({
      v: 1,
      type: "syncRequest",
      reqId: "r1",
      kind: "submitOps",
      body: '{"ops":[]}',
    });
    expect(
      decodeOut(
        JSON.stringify({
          v: 1,
          type: "syncStatus",
          page: "page-1",
          state: "conflict",
          message: "preserved",
        }),
      ),
    ).toEqual({
      v: 1,
      type: "syncStatus",
      page: "page-1",
      state: "conflict",
      message: "preserved",
    });
    expect(
      decodeOut(
        JSON.stringify({
          v: 1,
          type: "syncRequest",
          reqId: "r",
          kind: "eval",
          body: "x",
        }),
      ),
    ).toBeNull();
    expect(
      decodeOut(
        JSON.stringify({
          v: 1,
          type: "syncRequest",
          reqId: "r",
          kind: "submitOps",
        }),
      ),
    ).toBeNull();
    expect(
      decodeOut(
        JSON.stringify({
          v: 1,
          type: "syncStatus",
          page: 3,
          state: "synced",
          message: null,
        }),
      ),
    ).toBeNull();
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

describe("decodeOut selection snapshot (P1.2-D2)", () => {
  const blockId = "44444444-4444-4444-8444-444444444444";
  const snapshot = {
    pageKey: {
      documentId: "11111111-1111-4111-8111-111111111111",
      revisionId: "22222222-2222-4222-8222-222222222222",
      layoutId: "boox-go103-v1-scientific-v1",
      pageId: "page-1",
    },
    blocks: [blockId],
    strokes: [
      {
        id: "s1",
        tool: "pen",
        order: 0,
        samples: [
          [0.1, 0.2, 0, 0.5],
          [0.2, 0.3, 8, null],
        ],
      },
    ],
  };

  it("decodes a selection with a well-formed snapshot", () => {
    const decoded = decodeOut(
      JSON.stringify({
        v: 1,
        type: "selection",
        blocks: [blockId],
        strokes: 1,
        snapshot,
      }),
    );
    expect(decoded).toEqual({
      v: 1,
      type: "selection",
      blocks: [blockId],
      strokes: 1,
      snapshot,
    });
  });

  it("still decodes the legacy bare selection without a snapshot", () => {
    expect(
      decodeOut(
        JSON.stringify({ v: 1, type: "selection", blocks: ["a"], strokes: 1 }),
      ),
    ).toEqual({ v: 1, type: "selection", blocks: ["a"], strokes: 1 });
  });

  it("rejects malformed snapshots", () => {
    const cases: unknown[] = [
      { ...snapshot, pageKey: { ...snapshot.pageKey, documentId: "nope" } },
      { ...snapshot, pageKey: { ...snapshot.pageKey, layoutId: "UPPER" } },
      { ...snapshot, blocks: [] },
      { ...snapshot, blocks: Array.from({ length: 9 }, (_, i) => `b${i}`) },
      {
        ...snapshot,
        strokes: [
          {
            id: "s1",
            tool: "pen",
            order: 0,
            samples: [[1.5, 0.1, null, null]],
          },
        ],
      },
      {
        ...snapshot,
        strokes: [
          {
            id: "s1",
            tool: "brush",
            order: 0,
            samples: [[0.1, 0.1, null, null]],
          },
        ],
      },
      {
        ...snapshot,
        strokes: [
          { id: "s1", tool: "pen", order: 0, samples: [[0.1, 0.1, -1, null]] },
        ],
      },
      {
        ...snapshot,
        strokes: [
          {
            id: "s1",
            tool: "pen",
            order: 0,
            samples: [[0.1, 0.1, null, null]],
          },
          {
            id: "s1",
            tool: "pen",
            order: 1,
            samples: [[0.2, 0.2, null, null]],
          },
        ],
      },
      {
        ...snapshot,
        strokes: Array.from({ length: 65 }, (_, i) => ({
          id: `s${i}`,
          tool: "pen",
          order: i,
          samples: [[0.5, 0.5, null, null]],
        })),
      },
    ];
    for (const bad of cases) {
      expect(
        decodeOut(
          JSON.stringify({
            v: 1,
            type: "selection",
            blocks: [blockId],
            strokes: 1,
            snapshot: bad,
          }),
        ),
      ).toBeNull();
    }
  });

  it("rejects a snapshot exceeding the byte cap", () => {
    const big = {
      ...snapshot,
      strokes: [
        {
          id: "s1",
          tool: "pen",
          order: 0,
          samples: Array.from({ length: 4096 }, () => [
            0.123456, 0.654321, 123456, 0.987654,
          ]),
        },
      ],
    };
    expect(
      decodeOut(
        JSON.stringify({
          v: 1,
          type: "selection",
          blocks: [blockId],
          strokes: 1,
          snapshot: big,
        }),
      ),
    ).toBeNull();
  });
});

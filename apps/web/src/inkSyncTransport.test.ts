import { afterEach, describe, expect, it, vi } from "vitest";

import { startInkSyncTransport } from "./inkSyncTransport";
import type { LemmaInkPort } from "./inkBridge";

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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  delete (globalThis as unknown as Record<string, unknown>)["window"];
  vi.unstubAllGlobals();
});

describe("inkSyncTransport (stateless relay)", () => {
  it("relays a frozen op batch verbatim and returns the acks under the same reqId", async () => {
    const port = fakePort();
    installWindow(port);
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        acks: [
          {
            opId: "op-1",
            annotationId: "ann-1",
            outcome: "applied",
            seq: 1,
            reason: null,
            replayed: false,
          },
        ],
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const off = startInkSyncTransport();
    const ops = {
      ops: [
        {
          opId: "op-1",
          kind: "put",
          documentId: "d",
          revisionId: "r",
          layoutId: "l",
          pageId: "p",
          annotationId: "ann-1",
          baseSeq: 0,
          payload: {
            version: 1,
            anchor: { kind: "page" },
            strokes: [],
            createdAtMs: 1,
            updatedAtMs: 1,
          },
        },
      ],
    };
    port.emit(
      JSON.stringify({
        v: 1,
        type: "syncRequest",
        reqId: "req-1",
        kind: "submitOps",
        body: JSON.stringify(ops),
      }),
    );
    await vi.waitFor(() => expect(port.posted.length).toBe(1));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("/api/ink/operations");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    // The native-frozen batch is sent byte-identical (semantically verbatim).
    expect(JSON.parse(init.body as string)).toEqual(ops);

    const response = JSON.parse(port.posted[0]!) as Record<string, unknown>;
    expect(response).toMatchObject({
      v: 1,
      type: "syncResponse",
      reqId: "req-1",
      ok: true,
    });
    expect(JSON.parse(response["body"] as string)).toEqual({
      acks: [
        expect.objectContaining({ opId: "op-1", outcome: "applied", seq: 1 }),
      ],
    });
    off();
  });

  it("pages a fetchPage request completely and answers in bounded chunks", async () => {
    const port = fakePort();
    installWindow(port);
    const annotation = (i: number) => ({
      id: `ann-${i}`,
      documentId: "d",
      revisionId: "r",
      layoutId: "l",
      pageId: "p",
      seq: 1,
      deleted: false,
      payload: {
        version: 1,
        anchor: { kind: "page" },
        strokes: [],
        createdAtMs: 1,
        updatedAtMs: 1,
      },
      updatedAt: new Date(0).toISOString(),
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          annotations: [annotation(1), annotation(2)],
          nextAfter: "ann-2",
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ annotations: [annotation(3)], nextAfter: null }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const off = startInkSyncTransport();
    port.emit(
      JSON.stringify({
        v: 1,
        type: "syncRequest",
        reqId: "req-9",
        kind: "fetchPage",
        body: JSON.stringify({
          documentId: "d",
          revisionId: "r",
          layoutId: "l",
          pageId: "p",
        }),
      }),
    );
    await vi.waitFor(() => expect(port.posted.length).toBe(1));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondUrl = (fetchMock.mock.calls[1] as unknown as [string])[0];
    expect(secondUrl).toContain("after=ann-2");

    const response = JSON.parse(port.posted[0]!) as Record<string, unknown>;
    expect(response).toMatchObject({
      type: "syncResponse",
      reqId: "req-9",
      ok: true,
    });
    const chunk = JSON.parse(response["body"] as string) as {
      index: number;
      count: number;
      annotations: unknown[];
    };
    expect(chunk.index).toBe(0);
    expect(chunk.count).toBe(1);
    expect(chunk.annotations).toHaveLength(3);
    off();
  });

  it("reports a transport failure as ok=false so native keeps the op pending", async () => {
    const port = fakePort();
    installWindow(port);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("network down")),
    );

    const off = startInkSyncTransport();
    port.emit(
      JSON.stringify({
        v: 1,
        type: "syncRequest",
        reqId: "req-err",
        kind: "submitOps",
        body: JSON.stringify({ ops: [{ opId: "op-x" }] }),
      }),
    );
    await vi.waitFor(() => expect(port.posted.length).toBe(1));
    const response = JSON.parse(port.posted[0]!) as Record<string, unknown>;
    expect(response).toMatchObject({ reqId: "req-err", ok: false });
    off();
  });

  it("holds no durable state: unsubscribing drops the relay", () => {
    const port = fakePort();
    installWindow(port);
    vi.stubGlobal("fetch", vi.fn());
    const off = startInkSyncTransport();
    off();
    port.emit(
      JSON.stringify({
        v: 1,
        type: "syncRequest",
        reqId: "req-after-off",
        kind: "fetchPage",
        body: JSON.stringify({}),
      }),
    );
    expect(port.posted).toHaveLength(0);
    expect(vi.mocked(fetch).mock.calls).toHaveLength(0);
  });
});

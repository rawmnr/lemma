import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type {
  InkAnnotation,
  InkAnnotationAck,
  InkAnnotationOp,
  InkAnnotationPayload,
} from "@lemma/contracts";
import { ApiError } from "./api";
import type { NativeAnnotation } from "./annotationSync";
import {
  INK_OUTBOX_KEY,
  InkStorageError,
  applyPageSnapshot,
  canonicalJson,
  inkSyncSummary,
  isDirty,
  listInkRecords,
  restoreChunks,
  committedEmitSeq,
  exportOutbox,
  importOutbox,
  restorePageInk,
  retryInkSync,
  stopInkSync,
  syncInk,
} from "./annotationSync";

const account = "acct-a";
const otherAccount = "acct-b";
const scope = {
  documentId: "11111111-1111-4111-8111-111111111111",
  revisionId: "22222222-2222-4222-8222-222222222222",
  layoutId: "layout-a",
  pageId: "page-1",
};
const otherScope = { ...scope, pageId: "page-2" };

function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    raw: () => data.get(INK_OUTBOX_KEY) ?? "",
    data,
  };
}

/** A storage that fails every write, like a full or disabled localStorage. */
function failingStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
  };
}

/**
 * Deterministic fake of the server contract: fingerprinted operation log,
 * replay with the recorded outcome, optimistic `baseSeq`, no resurrection and
 * keyset-paged page reads. The real server behaviour is covered by the
 * PostgreSQL integration test; this keeps the client protocol assertions fast.
 */
function fakeServer(options: { pageSize?: number } = {}) {
  const pageSize = options.pageSize ?? 50;
  const rows = new Map<
    string,
    {
      seq: number;
      payload: InkAnnotationPayload | null;
      deleted: boolean;
      scope: typeof scope;
    }
  >();
  const log = new Map<string, { fingerprint: string; ack: InkAnnotationAck }>();
  const submitted: InkAnnotationOp[] = [];
  let offline: Error | null = null;
  let gate: Promise<void> | null = null;

  const api = {
    submit: async (ops: InkAnnotationOp[]): Promise<InkAnnotationAck[]> => {
      submitted.push(...ops.map((op) => structuredClone(op)));
      if (gate) await gate;
      if (offline) throw offline;
      const acks: InkAnnotationAck[] = [];
      for (const op of ops) {
        const fingerprint = canonicalJson(op);
        const recorded = log.get(op.opId);
        if (recorded) {
          acks.push(
            recorded.fingerprint === fingerprint
              ? { ...recorded.ack, replayed: true }
              : {
                  opId: op.opId,
                  annotationId: op.annotationId,
                  outcome: "rejected",
                  seq: 0,
                  reason: "Operation id reused with different content.",
                  replayed: true,
                },
          );
          continue;
        }
        const row = rows.get(op.annotationId);
        const current = row?.seq ?? 0;
        let verdict: InkAnnotationAck;
        if (op.kind === "put" && row?.deleted) {
          verdict = {
            opId: op.opId,
            annotationId: op.annotationId,
            outcome: "rejected",
            seq: 0,
            reason:
              "Annotation is deleted; new ink needs a new annotation identity.",
            replayed: false,
          };
        } else if (op.baseSeq !== current) {
          verdict = {
            opId: op.opId,
            annotationId: op.annotationId,
            outcome: "stale",
            seq: current,
            reason: "Newer annotation version on the server.",
            replayed: false,
          };
        } else if (op.kind === "put") {
          rows.set(op.annotationId, {
            seq: current + 1,
            payload: op.payload,
            deleted: false,
            scope: {
              documentId: op.documentId,
              revisionId: op.revisionId,
              layoutId: op.layoutId,
              pageId: op.pageId,
            },
          });
          verdict = {
            opId: op.opId,
            annotationId: op.annotationId,
            outcome: "applied",
            seq: current + 1,
            reason: null,
            replayed: false,
          };
        } else {
          const seq = row && row.deleted ? current : current + 1;
          rows.set(op.annotationId, {
            seq,
            payload: null,
            deleted: true,
            scope: row?.scope ?? scope,
          });
          verdict = {
            opId: op.opId,
            annotationId: op.annotationId,
            outcome: "applied",
            seq,
            reason: null,
            replayed: false,
          };
        }
        log.set(op.opId, { fingerprint, ack: verdict });
        acks.push(verdict);
      }
      return acks;
    },
    listPage: async (
      pageScope: typeof scope,
      after: string | null,
    ): Promise<{ annotations: InkAnnotation[]; nextAfter: string | null }> => {
      if (offline) throw offline;
      const matching = [...rows.entries()]
        .filter(
          ([, row]) =>
            row.scope.documentId === pageScope.documentId &&
            row.scope.revisionId === pageScope.revisionId &&
            row.scope.layoutId === pageScope.layoutId &&
            row.scope.pageId === pageScope.pageId,
        )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .filter(([id]) => after === null || id > after);
      const slice = matching.slice(0, pageSize);
      return {
        annotations: slice.map(([id, row]) => ({
          id,
          documentId: pageScope.documentId,
          revisionId: pageScope.revisionId,
          layoutId: pageScope.layoutId,
          pageId: pageScope.pageId,
          seq: row.seq,
          deleted: row.deleted,
          payload: row.payload,
          updatedAt: "2026-12-10T00:00:00.000Z",
        })),
        nextAfter:
          matching.length > pageSize ? slice[slice.length - 1]![0] : null,
      };
    },
  };

  return {
    api,
    rows,
    log,
    submitted,
    goOffline: (error: Error) => {
      offline = error;
    },
    goOnline: () => {
      offline = null;
    },
    /** Delays every submission until the returned release is called. */
    hold: () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = () => {
          gate = null;
          resolve();
        };
      });
      return release;
    },
    remotePut: (id: string, payload: InkAnnotationPayload, seq = 1) => {
      rows.set(id, { seq, payload, deleted: false, scope });
    },
    remoteDelete: (id: string, seq = 2) => {
      rows.set(id, { seq, payload: null, deleted: true, scope });
    },
  };
}

let counter = 0;
const ids = () =>
  `00000000-0000-4000-8000-${String((counter += 1)).padStart(12, "0")}`;
const annotationId = (name: string) =>
  `aaaaaaaa-aaaa-4aaa-8aaa-${name.padStart(12, "0")}`;

function payload(
  strokes: {
    id: string;
    tool?: "pen" | "eraser";
    order: number;
    samples: number[][];
  }[],
  overrides: Partial<InkAnnotationPayload> = {},
): InkAnnotationPayload {
  return {
    version: 1,
    anchor: { kind: "block", blockId: "44444444-4444-4444-8444-444444444444" },
    strokes: strokes.map((stroke) => ({
      tool: "pen" as const,
      ...stroke,
    })) as InkAnnotationPayload["strokes"],
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

const pen = (id: string, count = 2, base = 0.1) => ({
  id,
  order: 0,
  samples: Array.from({ length: count }, (_, index) => [
    base + index * 0.01,
    0.2 + index * 0.01,
    index * 8,
    0.5,
  ]),
});

function env(server: ReturnType<typeof fakeServer>, store = storage()) {
  return { storage: store, api: server.api, randomId: ids };
}

/**
 * The same deterministic native fixture the shell encoder produces and the
 * PostgreSQL integration test replays, so the outbox is exercised on the exact
 * bytes the device emits (vectors, tools, order, anchors, timestamps).
 */
const NATIVE_FIXTURE = JSON.parse(
  readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "..",
      "..",
      "fixtures",
      "ink",
      "native-annotation-payload.json",
    ),
    "utf8",
  ),
) as {
  annotations: {
    annotationId: string;
    payload: {
      version: 1;
      anchor: { kind: "page" } | { kind: "block"; blockId: string };
      strokes: {
        id: string;
        tool: string;
        order: number;
        samples: unknown[][];
      }[];
      createdAtMs: number;
      updatedAtMs: number;
    };
  }[];
};

/** The fixture's own page identity (the shell's layout/page tokens). */
const nativeScope = {
  ...scope,
  layoutId: "layout-native",
  pageId: "page-native",
};

/** The fixture's block anchor id; a consumer maps it onto its own document AST. */
const nativeBlockId = "block-a";
describe("immutable operations and idempotency", () => {
  it("persists the complete operation before sending and acknowledges once", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("1");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );

    const pending = listInkRecords(account, { storage: store })[0]!;
    expect(pending.inflight).toBeNull();
    expect(pending.state).toBe("local");

    const result = await syncInk(account, env(server, store));
    expect(result).toMatchObject({ applied: 1, submitted: 1 });
    const record = listInkRecords(account, { storage: store })[0]!;
    expect(record).toMatchObject({ state: "synced", seq: 1 });
    expect(isDirty(record)).toBe(false);
    expect(server.submitted).toHaveLength(1);
    // The request carried a complete operation, not a reference to mutable state.
    const sent = server.submitted[0]!;
    expect(sent.kind).toBe("put");
    expect(canonicalJson(sent)).toContain("samples");

    const again = await syncInk(account, env(server, store));
    expect(again.submitted).toBe(0);
  });

  it("keeps an offline capture across a restart and resends identical bytes", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("2");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );

    server.goOffline(new ApiError(0, "Network error"));
    expect((await syncInk(account, env(server, store))).failed).toBe(true);
    const queued = listInkRecords(account, { storage: store })[0]!;
    expect(queued.state).toBe("local");
    expect(queued.inflight).not.toBeNull();
    const firstBytes = canonicalJson(queued.inflight);

    server.goOnline();
    const outcome = await syncInk(account, env(server, store));
    expect(outcome.applied).toBe(1);
    expect(canonicalJson(server.submitted[0])).toBe(firstBytes);
    expect(canonicalJson(server.submitted[1])).toBe(firstBytes);
  });

  it("converges after a lost acknowledgement of an applied operation", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("3");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );

    const realSubmit = server.api.submit;
    server.api.submit = async (ops) => {
      await realSubmit(ops);
      throw new ApiError(0, "Network error");
    };
    expect((await syncInk(account, env(server, store))).failed).toBe(true);
    server.api.submit = realSubmit;

    const retried = await syncInk(account, env(server, store));
    expect(retried).toMatchObject({ applied: 1, replayed: 1, stale: 0 });
    expect(server.rows.get(id)?.seq).toBe(1);
    expect(listInkRecords(account, { storage: store })[0]).toMatchObject({
      state: "synced",
      seq: 1,
    });
  });

  it("never treats a replayed refusal as success", async () => {
    // Stale refusal, lost acknowledgement: the replay must stay a refusal.
    const staleServer = fakeServer();
    const staleStore = storage();
    const staleId = annotationId("4");
    staleServer.remotePut(staleId, payload([pen("remote")]), 3);
    applyPageSnapshot(
      account,
      scope,
      [{ id: staleId, payload: payload([pen("local")]) }],
      { complete: true },
      env(staleServer, staleStore),
    );
    const staleSubmit = staleServer.api.submit;
    staleServer.api.submit = async (ops) => {
      await staleSubmit(ops);
      throw new ApiError(0, "Network error");
    };
    expect((await syncInk(account, env(staleServer, staleStore))).failed).toBe(
      true,
    );
    staleServer.api.submit = staleSubmit;
    const staleRetry = await syncInk(account, env(staleServer, staleStore));
    expect(staleRetry).toMatchObject({ stale: 1, applied: 0 });
    expect(listInkRecords(account, { storage: staleStore })[0]).toMatchObject({
      state: "failed",
      permanent: true,
    });
    expect(staleServer.rows.get(staleId)?.seq).toBe(3);

    // Rejected refusal, lost acknowledgement: also never success.
    const rejectedServer = fakeServer();
    const rejectedStore = storage();
    const rejectedId = annotationId("5");
    rejectedServer.remoteDelete(rejectedId, 2);
    applyPageSnapshot(
      account,
      scope,
      [{ id: rejectedId, payload: payload([pen("s1")]) }],
      { complete: true },
      env(rejectedServer, rejectedStore),
    );
    rejectedServer.goOffline(new ApiError(0, "Network error"));
    await syncInk(account, env(rejectedServer, rejectedStore));
    rejectedServer.goOnline();
    const rejected = await syncInk(account, env(rejectedServer, rejectedStore));
    expect(rejected).toMatchObject({ rejected: 1, applied: 0 });
    expect(listInkRecords(account, { storage: rejectedStore })[0]?.state).toBe(
      "failed",
    );
  });

  it("preserves edits made while a request is in flight and drains the rest", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("6");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );

    const release = server.hold();
    const running = syncInk(account, env(server, store));
    await Promise.resolve();
    // The learner keeps drawing while the first operation is in flight.
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id,
          payload: payload([pen("s1"), { ...pen("s2", 2, 0.4), order: 1 }]),
        },
      ],
      { complete: true },
      env(server, store),
    );
    release();
    await running;
    // The drain continues with the edit instead of dropping it.
    const records = await (async () => {
      for (let guard = 0; guard < 4; guard += 1) {
        await syncInk(account, env(server, store));
        const current = listInkRecords(account, { storage: store })[0]!;
        if (!isDirty(current) && !current.inflight) return current;
      }
      return listInkRecords(account, { storage: store })[0]!;
    })();
    expect(records.state).toBe("synced");
    expect(server.rows.get(id)?.seq).toBe(2);
    expect(server.rows.get(id)?.payload?.strokes).toHaveLength(2);
  });

  it("serializes concurrent drains and processes more than one batch", async () => {
    const server = fakeServer();
    const store = storage();
    for (let index = 0; index < 40; index += 1) {
      applyPageSnapshot(
        account,
        scope,
        [
          {
            id: annotationId(`${100 + index}`),
            payload: payload([pen(`s${index}`)]),
          },
        ],
        { complete: false },
        env(server, store),
      );
    }
    // Two concurrent callers share one drain instead of double-submitting.
    const [first, second] = await Promise.all([
      syncInk(account, env(server, store)),
      syncInk(account, env(server, store)),
    ]);
    expect(first).toBe(second);
    expect(server.submitted.filter((op) => op.kind === "put")).toHaveLength(40);
    expect(listInkRecords(account, { storage: store })).toHaveLength(40);
    expect(
      listInkRecords(account, { storage: store }).every(
        (record) => record.state === "synced",
      ),
    ).toBe(true);
  });

  it("treats a reused operation id carrying different content as a refusal", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("7");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    const appliedOpId = server.submitted[0]!.opId;

    // Simulate a corrupted client retry: the recorded operation id is reused for
    // different bytes, which the server must refuse rather than acknowledge.
    const [record] = listInkRecords(account, { storage: store });
    store.setItem(
      INK_OUTBOX_KEY,
      JSON.stringify([
        {
          ...record,
          state: "local",
          inflight: {
            opId: appliedOpId,
            kind: "put",
            ...scope,
            annotationId: id,
            baseSeq: 1,
            payload: payload([pen("different")]),
          },
        },
      ]),
    );
    const refused = await syncInk(account, env(server, store));
    expect(refused).toMatchObject({ rejected: 1, applied: 0 });
    expect(listInkRecords(account, { storage: store })[0]).toMatchObject({
      state: "failed",
      permanent: true,
      lastError: "Operation id reused with different content.",
    });
    expect(server.rows.get(id)?.payload?.strokes[0]?.samples[0]?.[0]).toBe(0.1);
  });
});

describe("lossless snapshot boundaries", () => {
  it("never deletes anything from an incomplete snapshot", async () => {
    const server = fakeServer();
    const store = storage();
    const keep = annotationId("8");
    const other = annotationId("9");
    applyPageSnapshot(
      account,
      scope,
      [
        { id: keep, payload: payload([pen("s1")]) },
        { id: other, payload: payload([pen("s2")]) },
      ],
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));

    // A later partial snapshot carries one annotation only: nothing is deleted.
    applyPageSnapshot(
      account,
      scope,
      [{ id: keep, payload: payload([pen("s1")]) }],
      { complete: false },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    expect(listInkRecords(account, { storage: store })).toHaveLength(2);
    expect(server.rows.get(other)?.deleted).toBe(false);

    // A complete snapshot that omits it is the explicit deletion signal.
    applyPageSnapshot(
      account,
      scope,
      [{ id: keep, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    expect(server.rows.get(other)?.deleted).toBe(true);
  });

  it("keeps stable capture timestamps and ignores content-identical re-emits", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("10");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));

    applyPageSnapshot(
      account,
      scope,
      [
        {
          id,
          payload: payload([pen("s1")], {
            createdAtMs: 9_000,
            updatedAtMs: 9_500,
          }),
        },
      ],
      { complete: true },
      env(server, store),
    );
    const record = listInkRecords(account, { storage: store })[0]!;
    expect(isDirty(record)).toBe(false);
    expect(record.payload?.createdAtMs).toBe(1_000);
    expect((await syncInk(account, env(server, store))).submitted).toBe(0);
  });

  it("surfaces a storage failure instead of pretending the ink was queued", async () => {
    const server = fakeServer();
    const broken = failingStorage();
    expect(() =>
      applyPageSnapshot(
        account,
        scope,
        [{ id: annotationId("11"), payload: payload([pen("s1")]) }],
        { complete: true },
        { storage: broken, api: server.api, randomId: ids },
      ),
    ).toThrow(InkStorageError);
    expect(listInkRecords(account, { storage: broken })).toEqual([]);
  });
});

describe("durable recovery and scope isolation", () => {
  it("never synchronizes another account's pending ink and preserves both", async () => {
    const server = fakeServer();
    const store = storage();
    applyPageSnapshot(
      otherAccount,
      scope,
      [{ id: annotationId("12"), payload: payload([pen("a")]) }],
      { complete: true },
      env(server, store),
    );
    server.goOffline(new ApiError(0, "Network error"));
    await syncInk(otherAccount, env(server, store));
    server.goOnline();

    expect(listInkRecords(account, { storage: store })).toEqual([]);
    const before = server.submitted.length;
    expect((await syncInk(account, env(server, store))).submitted).toBe(0);
    expect(server.submitted.length).toBe(before);
    expect(listInkRecords(otherAccount, { storage: store })[0]).toMatchObject({
      accountId: otherAccount,
      state: "local",
    });
    expect((await syncInk(otherAccount, env(server, store))).applied).toBe(1);
    // Both accounts' records still coexist in one storage.
    expect(JSON.parse(store.raw())).toHaveLength(1);
  });

  it("blocks after a revoked session and only retries on demand", async () => {
    const server = fakeServer();
    const store = storage();
    applyPageSnapshot(
      account,
      scope,
      [{ id: annotationId("13"), payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );
    server.goOffline(new ApiError(401, "Unauthorized"));
    expect((await syncInk(account, env(server, store))).failed).toBe(true);
    const blocked = listInkRecords(account, { storage: store })[0]!;
    expect(blocked).toMatchObject({ state: "failed", blocked: true });
    expect(blocked.payload).not.toBeNull();
    expect((await syncInk(account, env(server, store))).submitted).toBe(0);

    server.goOnline();
    const retried = await retryInkSync(account, env(server, store));
    expect(retried.applied).toBe(1);
    expect(listInkRecords(account, { storage: store })[0]?.state).toBe(
      "synced",
    );
  });

  it("never resurrects stale cached ink under another identity", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("14");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    applyPageSnapshot(
      account,
      scope,
      [],
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    expect(server.rows.get(id)?.deleted).toBe(true);

    // The same native identity reappears: a stale cache, not new capture.
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("fresh")]) }],
      { complete: true },
      env(server, store),
    );
    const before = server.submitted.length;
    await syncInk(account, env(server, store));
    // A tombstone is final: nothing is invented, nothing is written, and the
    // stale ink is preserved locally and visibly instead of silently dropped.
    expect(server.submitted).toHaveLength(before);
    expect(server.rows.get(id)?.deleted).toBe(true);
    const stale = listInkRecords(account, { storage: store }).find(
      (record) => record.annotationId === id,
    )!;
    expect(stale.state).toBe("failed");
    expect(stale.permanent).toBe(true);
    expect(stale.payload?.strokes.map((stroke) => stroke.id)).toEqual([
      "fresh",
    ]);

    // Genuinely new capture carries a new native identity (the shell bumps its
    // page epoch on Clear), and that one synchronizes.
    const fresh = annotationId("114");
    applyPageSnapshot(
      account,
      scope,
      [{ id: fresh, payload: payload([pen("fresh")]) }],
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    expect(server.rows.get(fresh)?.deleted).toBe(false);
    expect(server.rows.get(id)?.deleted).toBe(true);
  });
});

describe("restore, deletion and conflict semantics", () => {
  it("restores a page completely across server pages and chunks it for the bridge", async () => {
    const server = fakeServer({ pageSize: 2 });
    const store = storage();
    for (let index = 0; index < 5; index += 1) {
      server.remotePut(
        annotationId(`${200 + index}`),
        payload([pen(`r${index}`)]),
        1,
      );
    }
    const restored = await restorePageInk(account, scope, env(server, store));
    expect(restored.error).toBeNull();
    expect(restored.annotations).toHaveLength(5);
    // Exact vector history survives the round trip.
    expect(restored.annotations[0]?.payload.strokes[0]?.samples).toEqual(
      payload([pen("r0")]).strokes[0]?.samples,
    );
    const chunks = restoreChunks(restored.annotations);
    expect(chunks.at(-1)?.last).toBe(true);
    expect(chunks.filter((chunk) => chunk.last)).toHaveLength(1);
    expect(
      chunks.reduce((sum, chunk) => sum + chunk.annotations.length, 0),
    ).toBe(5);
    // Restored ink is not re-uploaded.
    expect((await syncInk(account, env(server, store))).submitted).toBe(0);
  });

  it("synchronizes the explicit deletion of restored annotations", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("15");
    server.remotePut(id, payload([pen("remote")]), 1);
    await restorePageInk(account, scope, env(server, store));
    // Restored-but-not-re-emitted ink is not tombstoned by a snapshot...
    applyPageSnapshot(
      account,
      scope,
      [],
      { complete: true },
      env(server, store),
    );
    expect(
      listInkRecords(account, { storage: store })[0]?.payload,
    ).not.toBeNull();
    // ...but once native holds it again (re-emit after apply) a Clear deletes it.
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("remote")]) }],
      { complete: true },
      env(server, store),
    );
    applyPageSnapshot(
      account,
      scope,
      [],
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    expect(server.rows.get(id)?.deleted).toBe(true);
  });

  it("rebases only on an exact stroke/sample prefix", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("16");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1", 3)]) }],
      { complete: true },
      env(server, store),
    );
    // The server holds the same stroke with different sample values.
    server.remotePut(id, payload([pen("s1", 3, 0.9)]), 2);
    const restored = await restorePageInk(account, scope, env(server, store));
    expect(restored.error).toContain("different annotation");
    const record = listInkRecords(account, { storage: store })[0]!;
    expect(record.state).toBe("failed");
    expect(record.remote?.seq).toBe(2);
    // Both states preserved, nothing overwritten.
    expect(record.payload?.strokes[0]?.samples[0]?.[0]).toBe(0.1);
    expect(server.rows.get(id)?.payload?.strokes[0]?.samples[0]?.[0]).toBe(0.9);
    await retryInkSync(account, env(server, store));
    expect(server.rows.get(id)?.seq).toBe(2);
  });

  it("rebases when the local history strictly extends the server snapshot", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("17");
    server.remotePut(id, payload([pen("s1")]), 2);
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id,
          payload: payload([pen("s1"), { ...pen("s2", 2, 0.5), order: 1 }]),
        },
      ],
      { complete: true },
      env(server, store),
    );
    const restored = await restorePageInk(account, scope, env(server, store));
    expect(restored.error).toBeNull();
    await syncInk(account, env(server, store));
    expect(server.rows.get(id)?.seq).toBe(3);
    expect(server.rows.get(id)?.payload?.strokes).toHaveLength(2);
  });

  it("refuses to overwrite a remote deletion with local ink", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("18");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );
    server.remoteDelete(id, 2);
    const restored = await restorePageInk(account, scope, env(server, store));
    expect(restored.error).toContain("deleted on the server");
    const record = listInkRecords(account, { storage: store })[0]!;
    expect(record.state).toBe("failed");
    expect(record.payload).not.toBeNull();
    expect(server.rows.get(id)?.deleted).toBe(true);
    await retryInkSync(account, env(server, store));
    expect(server.rows.get(id)?.deleted).toBe(true);
    expect(
      listInkRecords(account, { storage: store })[0]?.payload,
    ).not.toBeNull();
  });

  it("reports a restore failure and succeeds on retry", async () => {
    const server = fakeServer();
    const store = storage();
    server.remotePut(annotationId("19"), payload([pen("r0")]), 1);
    server.goOffline(new ApiError(0, "Network error"));
    const failed = await restorePageInk(account, scope, env(server, store));
    expect(failed.annotations).toEqual([]);
    expect(failed.error).toBeTruthy();
    server.goOnline();
    const retried = await restorePageInk(account, scope, env(server, store));
    expect(retried.error).toBeNull();
    expect(retried.annotations).toHaveLength(1);
  });

  it("keeps page scopes apart", async () => {
    const server = fakeServer();
    const store = storage();
    server.remotePut(annotationId("20"), payload([pen("r0")]), 1);
    expect(
      (await restorePageInk(account, otherScope, env(server, store)))
        .annotations,
    ).toEqual([]);
    expect(
      (await restorePageInk(account, scope, env(server, store))).annotations,
    ).toHaveLength(1);
  });

  it("summarizes local, syncing, synced and failed records", async () => {
    const server = fakeServer();
    const store = storage();
    applyPageSnapshot(
      account,
      scope,
      [{ id: annotationId("21"), payload: payload([pen("s1")]) }],
      { complete: true },
      env(server, store),
    );
    expect(inkSyncSummary(account, { storage: store })).toMatchObject({
      pending: 1,
      synced: 0,
    });
    await syncInk(account, env(server, store));
    expect(inkSyncSummary(account, { storage: store })).toMatchObject({
      pending: 0,
      synced: 1,
      failed: 0,
    });
  });
});

describe("durable handoff, recovery and session fencing", () => {
  it("separates a local handoff from a server commitment", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("31");
    server.goOffline(new Error("offline"));
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      { complete: true, emitSeq: 1 },
      env(server, store),
    );
    // Queued on this device only: the shell may not drop its copy yet.
    expect(committedEmitSeq(account, scope, { storage: store }, { acceptedEmitSeq: 1 })).toBe(0);
    // An offline queue write is not a commitment.
    server.goOnline();
    await syncInk(account, env(server, store));
    expect(committedEmitSeq(account, scope, { storage: store }, { acceptedEmitSeq: 1 })).toBe(1);
  });

  it("keeps a page uncommitted while one of its annotations is still unsent", async () => {
    const server = fakeServer();
    const store = storage();
    server.goOffline(new Error("offline"));
    applyPageSnapshot(
      account,
      scope,
      [
        { id: annotationId("32"), payload: payload([pen("a")]) },
        { id: annotationId("33"), payload: payload([pen("b")]) },
      ],
      { complete: true, emitSeq: 2 },
      env(server, store),
    );
    expect(committedEmitSeq(account, scope, { storage: store }, { acceptedEmitSeq: 2 })).toBe(0);

    // One of them is refused permanently: the page still owes snapshot 2.
    const records = listInkRecords(account, { storage: store });
    records[0]!.permanent = true;
    records[0]!.state = "failed";
    store.setItem(
      INK_OUTBOX_KEY,
      JSON.stringify(records.map((record) => ({ ...record }))),
    );
    server.goOnline();
    await syncInk(account, env(server, store));
    expect(committedEmitSeq(account, scope, { storage: store }, { acceptedEmitSeq: 2 })).toBe(0);
  });

  it("recovers unsent operations after browser storage is wiped by a server switch", async () => {
    const server = fakeServer();
    const first = storage();
    server.goOffline(new Error("offline"));
    applyPageSnapshot(
      account,
      scope,
      [{ id: annotationId("34"), payload: payload([pen("offline-ink")]) }],
      { complete: true, emitSeq: 1 },
      env(server, first),
    );
    const stash = exportOutbox(account, { storage: first });
    const opId =
      listInkRecords(account, { storage: first })[0]?.inflight?.opId ?? null;

    // Server switch: browser storage is gone, native's mirror is not.
    const wiped = storage();
    const otherAccountStore = storage();
    expect(
      importOutbox(otherAccount, stash, { storage: otherAccountStore }),
    ).toBe(0);
    expect(
      listInkRecords(otherAccount, { storage: otherAccountStore }),
    ).toHaveLength(0);
    expect(importOutbox(account, stash, { storage: wiped })).toBe(1);

    // The recovered operation is the same bytes under the same operation id.
    server.goOnline();
    await syncInk(account, env(server, wiped));
    expect(server.rows.get(annotationId("34"))?.payload?.strokes[0]?.id).toBe(
      "offline-ink",
    );
    if (opId)
      expect(server.submitted.some((op) => op.opId === opId)).toBe(true);
  });

  it("never lets an import overwrite newer local state", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("35");
    const stale = exportOutbox(account, { storage: store });
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("newer")]) }],
      { complete: true, emitSeq: 2 },
      env(server, store),
    );
    expect(importOutbox(account, stale, { storage: store })).toBe(0);
    const record = listInkRecords(account, { storage: store })[0]!;
    expect(record.payload?.strokes[0]?.id).toBe("newer");
    expect(record.emitSeq).toBe(2);
  });

  it("reverts to the acknowledged content when the shell goes back", async () => {
    const server = fakeServer();
    const store = storage();
    const id = annotationId("36");
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("a")]) }],
      { complete: true, emitSeq: 1 },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    const applied = server.submitted.length;

    // A new stroke, then the learner undoes it: the desired state is back to A.
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("a"), pen("b")]) }],
      { complete: true, emitSeq: 2 },
      env(server, store),
    );
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("a")]) }],
      { complete: true, emitSeq: 3 },
      env(server, store),
    );
    expect(isDirty(listInkRecords(account, { storage: store })[0]!)).toBe(
      false,
    );
    await syncInk(account, env(server, store));
    expect(server.submitted).toHaveLength(applied);
    expect(committedEmitSeq(account, scope, { storage: store }, { acceptedEmitSeq: 3 })).toBe(3);
  });

  it("stops a drain on logout and ignores its delayed acknowledgement", async () => {
    const server = fakeServer();
    const store = storage();
    applyPageSnapshot(
      account,
      scope,
      [{ id: annotationId("37"), payload: payload([pen("pending")]) }],
      { complete: true, emitSeq: 1 },
      env(server, store),
    );
    const release = server.hold();
    const running = syncInk(account, env(server, store));
    stopInkSync(account);
    release();
    await running;
    // The session fence settled nothing locally, and the queued operation is still
    // the same bytes under the same id, so the retry is a replay (the server may
    // have applied it before the transition; nothing is lost either way).
    const record = listInkRecords(account, { storage: store })[0]!;
    expect(record.inflight).not.toBeNull();
    expect(record.state).not.toBe("synced");
    const opId = record.inflight!.opId;
    await syncInk(account, env(server, store));
    expect(server.submitted.filter((op) => op.opId === opId)).toHaveLength(2);
    expect(listInkRecords(account, { storage: store })[0]?.state).toBe(
      "synced",
    );
  });

  it("writes nothing when a restore completes after the account switched", async () => {
    const server = fakeServer();
    const store = storage();
    server.remotePut(annotationId("38"), payload([pen("remote")]), 1);
    const restored = await restorePageInk(
      account,
      scope,
      env(server, store),
      () => false,
    );
    expect(restored.annotations).toHaveLength(0);
    expect(listInkRecords(account, { storage: store })).toHaveLength(0);

    // The same fence catches a logout that happened while the listing was open.
    const pending = restorePageInk(account, scope, env(server, store));
    stopInkSync(account);
    const afterLogout = await pending;
    expect(afterLogout.annotations).toHaveLength(0);
    expect(listInkRecords(account, { storage: store })).toHaveLength(0);
  });

  it("refuses an unreadable queue instead of overwriting it", () => {
    const store = storage();
    store.data.set(INK_OUTBOX_KEY, "{not json");
    expect(() => listInkRecords(account, { storage: store })).toThrow(
      InkStorageError,
    );
    expect(store.data.get(INK_OUTBOX_KEY)).toBe("{not json");
  });
});

describe("shared native fixture", () => {
  const native: NativeAnnotation[] = NATIVE_FIXTURE.annotations.map(
    (annotation) => ({
      id: annotation.annotationId,
      payload: {
        ...annotation.payload,
        anchor:
          annotation.payload.anchor.kind === "block"
            ? { kind: "block", blockId: nativeBlockId }
            : { kind: "page" },
      } as InkAnnotationPayload,
    }),
  );

  it("drains the device's own bytes as immutable operations and resends nothing", async () => {
    const server = fakeServer();
    const store = storage();

    applyPageSnapshot(
      account,
      nativeScope,
      native,
      { complete: true },
      env(server, store),
    );
    const result = await syncInk(account, env(server, store));
    expect(result).toMatchObject({
      submitted: native.length,
      applied: native.length,
      failed: false,
    });

    const submitted = server.submitted;
    expect(submitted).toHaveLength(native.length);
    for (const op of submitted) {
      expect(op.kind).toBe("put");
      expect(op.baseSeq).toBe(0);
      expect(op.layoutId).toBe(nativeScope.layoutId);
      expect(op.pageId).toBe(nativeScope.pageId);
      const expected = native.find(
        (annotation) => annotation.id === op.annotationId,
      );
      expect(expected).toBeDefined();
      expect(op.kind === "put" ? op.payload : null).toStrictEqual(
        expected!.payload,
      );
    }

    // A second drain has nothing to send: the acknowledged content is immutable.
    const before = submitted.length;
    await syncInk(account, env(server, store));
    expect(server.submitted).toHaveLength(before);
    expect(inkSyncSummary(account, { storage: store })).toMatchObject({
      pending: 0,
      synced: native.length,
      failed: 0,
    });

    // An unchanged native re-emit is not a new write either.
    applyPageSnapshot(
      account,
      nativeScope,
      native,
      { complete: true },
      env(server, store),
    );
    await syncInk(account, env(server, store));
    expect(server.submitted).toHaveLength(before);
  });
});

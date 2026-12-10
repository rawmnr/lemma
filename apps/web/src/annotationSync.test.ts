import { describe, expect, it } from "vitest";
import type {
  InkAnnotation,
  InkAnnotationAck,
  InkAnnotationOp,
  InkAnnotationPayload,
} from "@lemma/contracts";
import { ApiError } from "./api";
import {
  INK_OUTBOX_KEY,
  applyPageSnapshot,
  canonicalJson,
  inkSyncSummary,
  isDirty,
  listInkRecords,
  restorePageInk,
  retryInkSync,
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

function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    raw: () => data.get(INK_OUTBOX_KEY) ?? "",
  };
}

/**
 * Deterministic fake of the server contract: idempotent operation ids, base
 * sequence enforcement and explicit tombstones. The real server behaviour is
 * covered by the PostgreSQL integration test; this fake keeps the client
 * protocol assertions fast and offline.
 */
function fakeServer() {
  const rows = new Map<
    string,
    { seq: number; payload: InkAnnotationPayload | null; deleted: boolean }
  >();
  const acked = new Map<string, InkAnnotationAck>();
  const submitted: InkAnnotationOp[] = [];
  let offline: Error | null = null;
  const api = {
    submit: async (ops: InkAnnotationOp[]): Promise<InkAnnotationAck[]> => {
      submitted.push(...ops);
      if (offline) throw offline;
      return ops.map((op) => {
        const previous = acked.get(op.opId);
        if (previous) return { ...previous, outcome: "duplicate" };
        const row = rows.get(op.annotationId);
        const current = row?.seq ?? 0;
        let ack: InkAnnotationAck;
        if (op.kind === "put") {
          if (row && row.seq !== op.baseSeq) {
            ack = {
              opId: op.opId,
              annotationId: op.annotationId,
              outcome: "stale",
              seq: current,
              reason: "Newer annotation version on the server.",
            };
          } else if (!row && op.baseSeq !== 0) {
            ack = {
              opId: op.opId,
              annotationId: op.annotationId,
              outcome: "stale",
              seq: 0,
              reason: "No such annotation.",
            };
          } else {
            const seq = current + 1;
            rows.set(op.annotationId, {
              seq,
              payload: op.payload,
              deleted: false,
            });
            ack = {
              opId: op.opId,
              annotationId: op.annotationId,
              outcome: "applied",
              seq,
              reason: null,
            };
          }
        } else {
          if (!row) {
            ack = {
              opId: op.opId,
              annotationId: op.annotationId,
              outcome: "applied",
              seq: 0,
              reason: null,
            };
          } else if (row.deleted && row.seq === op.baseSeq) {
            ack = {
              opId: op.opId,
              annotationId: op.annotationId,
              outcome: "applied",
              seq: current,
              reason: null,
            };
          } else if (row.seq !== op.baseSeq) {
            ack = {
              opId: op.opId,
              annotationId: op.annotationId,
              outcome: "stale",
              seq: current,
              reason: "Newer annotation version on the server.",
            };
          } else {
            const seq = current + 1;
            rows.set(op.annotationId, { seq, payload: null, deleted: true });
            ack = {
              opId: op.opId,
              annotationId: op.annotationId,
              outcome: "applied",
              seq,
              reason: null,
            };
          }
        }
        acked.set(op.opId, ack);
        return ack;
      });
    },
    list: async (documentId: string, revisionId: string) =>
      [...rows.entries()].map(([id, row]) => ({
        id,
        documentId,
        revisionId,
        layoutId: scope.layoutId,
        pageId: scope.pageId,
        seq: row.seq,
        deleted: row.deleted,
        payload: row.payload,
        updatedAt: "2026-12-10T00:00:00.000Z",
      })) satisfies InkAnnotation[],
  };
  return {
    api,
    rows,
    submitted,
    goOffline: (error: Error) => {
      offline = error;
    },
    goOnline: () => {
      offline = null;
    },
    /** Direct server-side mutation, standing in for another client. */
    overwrite: (id: string, payload: InkAnnotationPayload, seq: number) => {
      rows.set(id, { seq, payload, deleted: false });
    },
  };
}

let counter = 0;
const ids = () => `op-${(counter += 1)}`;

function payload(
  strokes: {
    id: string;
    tool: "pen" | "eraser";
    order: number;
    samples: number[][];
  }[],
  overrides: Partial<InkAnnotationPayload> = {},
): InkAnnotationPayload {
  return {
    version: 1,
    anchor: { kind: "block", blockId: "44444444-4444-4444-8444-444444444444" },
    strokes: strokes as InkAnnotationPayload["strokes"],
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    ...overrides,
  };
}

let penIndex = 0;
const pen = (id: string, count = 2) => ({
  id,
  tool: "pen" as const,
  order: penIndex++,
  samples: Array.from({ length: count }, (_, index) => [
    0.1 + index * 0.01,
    0.2 + index * 0.01,
    index * 8,
    0.5,
  ]),
});

describe("ink outbox", () => {
  it("persists a capture and acknowledges it once, surviving a reload", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };

    applyPageSnapshot(
      account,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
      ],
      env,
    );
    expect(listInkRecords(account, env)[0]?.state).toBe("local");

    const first = await syncInk(account, env);
    expect(first).toMatchObject({ applied: 1, submitted: 1 });

    // Reload: a fresh read of the same storage holds the acknowledged record.
    const reloaded = listInkRecords(account, { storage: store });
    expect(reloaded[0]).toMatchObject({ state: "synced", seq: 1 });
    expect(isDirty(reloaded[0]!)).toBe(false);

    // Re-syncing after the reload submits nothing.
    const again = await syncInk(account, env);
    expect(again.submitted).toBe(0);
    expect(server.submitted).toHaveLength(1);
  });

  it("keeps an offline capture across a restart and reuses its operation id", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
      ],
      env,
    );

    server.goOffline(new ApiError(0, "Network error"));
    const offline = await syncInk(account, env);
    expect(offline.failed).toBe(true);
    const pending = listInkRecords(account, env)[0]!;
    expect(pending.state).toBe("local");
    expect(pending.inflight).not.toBeNull();
    const opId = pending.inflight!.opId;

    server.goOnline();
    // Restart: same storage, fresh module state, nothing else.
    const outcome = await syncInk(account, {
      storage: store,
      api: server.api,
      randomId: ids,
    });
    expect(outcome.applied).toBe(1);
    expect(server.submitted.at(-1)?.opId).toBe(opId);
    expect(listInkRecords(account, env)[0]).toMatchObject({
      state: "synced",
      seq: 1,
    });
  });

  it("does not duplicate ink when the acknowledgement is lost", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
      ],
      env,
    );

    // The server applies the operation but the response never arrives.
    const original = server.api.submit;
    server.api.submit = async (ops) => {
      await original(ops);
      throw new ApiError(0, "Network error");
    };
    expect((await syncInk(account, env)).failed).toBe(true);
    server.api.submit = original;

    const retried = await syncInk(account, env);
    expect(retried.duplicates).toBe(1);
    expect(retried.applied).toBe(0);
    expect(server.rows.get("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")?.seq).toBe(
      1,
    );
    expect(listInkRecords(account, env)[0]).toMatchObject({
      state: "synced",
      seq: 1,
    });
  });

  it("keeps several independent annotations on one page", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          payload: payload([pen("s2")], { anchor: { kind: "page" } }),
        },
      ],
      env,
    );
    const result = await syncInk(account, env);
    expect(result.applied).toBe(2);
    expect(server.rows.size).toBe(2);
    expect(listInkRecords(account, env).map((r) => r.state)).toEqual([
      "synced",
      "synced",
    ]);
    expect(listInkRecords(account, env).map((r) => r.seq)).toEqual([1, 1]);
  });

  it("synchronizes a newer version of an already acknowledged annotation", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      env,
    );
    await syncInk(account, env);

    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1"), pen("s2")]) }],
      env,
    );
    const second = await syncInk(account, env);
    expect(second.applied).toBe(1);
    expect(server.rows.get(id)?.seq).toBe(2);
    expect(server.submitted.at(-1)?.baseSeq).toBe(1);
  });

  it("tombstones annotations this client created and no longer has", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      env,
    );
    await syncInk(account, env);

    // Explicit Clear / erased to nothing: the page snapshot is now empty.
    applyPageSnapshot(account, scope, [], env);
    const result = await syncInk(account, env);
    expect(result.applied).toBe(1);
    expect(server.rows.get(id)).toMatchObject({ deleted: true, seq: 2 });
    expect(listInkRecords(account, env)[0]).toMatchObject({
      state: "synced",
      payload: null,
    });
  });

  it("never tombstones ink that came from the server", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    server.overwrite(id, payload([pen("remote")]), 1);
    await restorePageInk(account, scope, env);

    applyPageSnapshot(account, scope, [], env);
    expect((await syncInk(account, env)).submitted).toBe(0);
    expect(server.rows.get(id)?.deleted).toBe(false);
  });

  it("marks a stale write failed and keeps the newer server state intact", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      env,
    );
    await syncInk(account, env);

    // Another client advances the annotation first.
    server.overwrite(id, payload([pen("other"), pen("other-2")]), 2);
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1"), pen("s1-b")]) }],
      env,
    );
    const stale = await syncInk(account, env);
    expect(stale.stale).toBe(1);
    const record = listInkRecords(account, env)[0]!;
    expect(record.state).toBe("failed");
    expect(record.permanent).toBe(true);
    expect(record.lastError).toContain("Newer annotation version");
    // The server still holds the other client's newer ink.
    expect(server.rows.get(id)?.seq).toBe(2);
    expect(canonicalJson(server.rows.get(id)?.payload)).toContain("other");

    // Re-syncing does not retry a permanent refusal on its own.
    expect((await syncInk(account, env)).submitted).toBe(0);
  });

  it("rebases a conflicting put on explicit retry only when it extends the server snapshot", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      env,
    );
    await syncInk(account, env);

    // A second device appended strokes; our snapshot extends that page's ink.
    server.overwrite(id, payload([pen("s1")]), 2);
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1", 4)]) }],
      env,
    );
    expect((await syncInk(account, env)).stale).toBe(1);

    const retried = await retryInkSync(account, env);
    expect(retried.applied).toBe(1);
    const record = listInkRecords(account, env)[0]!;
    expect(record.state).toBe("synced");
    expect(record.seq).toBe(3);
    expect(server.rows.get(id)?.payload?.strokes[0]?.samples).toHaveLength(4);
  });

  it("refuses to rebase a destructive operation over newer server ink", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("s1")]) }],
      env,
    );
    await syncInk(account, env);

    applyPageSnapshot(account, scope, [], env);
    // Another client rewrote the annotation before our delete arrived.
    server.overwrite(id, payload([pen("s1"), pen("s2")]), 2);
    expect((await syncInk(account, env)).stale).toBe(1);

    await retryInkSync(account, env);
    const record = listInkRecords(account, env)[0]!;
    expect(record.state).toBe("failed");
    expect(record.lastError).toContain("deletion was not retried");
    expect(server.rows.get(id)?.deleted).toBe(false);
  });

  it("reports a server refusal without retrying it", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    server.api.submit = async (ops) =>
      ops.map((op) => ({
        opId: op.opId,
        annotationId: op.annotationId,
        outcome: "rejected" as const,
        seq: 0,
        reason: "Unknown document revision for this account.",
      }));
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
      ],
      env,
    );
    const result = await syncInk(account, env);
    expect(result.rejected).toBe(1);
    expect(listInkRecords(account, env)[0]).toMatchObject({
      state: "failed",
      permanent: true,
      lastError: "Unknown document revision for this account.",
    });
    expect((await syncInk(account, env)).submitted).toBe(0);
  });

  it("stops after a revoked session and keeps the pending ink private", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
      ],
      env,
    );
    server.goOffline(new ApiError(401, "Unauthorized"));
    const result = await syncInk(account, env);
    expect(result.failed).toBe(true);
    const record = listInkRecords(account, env)[0]!;
    expect(record.state).toBe("failed");
    expect(record.payload).not.toBeNull();
    expect(record.blocked).toBe(true);
    expect((await syncInk(account, env)).submitted).toBe(0);
  });

  it("never synchronizes another account's pending ink", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    applyPageSnapshot(
      otherAccount,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
      ],
      env,
    );
    server.goOffline(new ApiError(0, "Network error"));
    await syncInk(otherAccount, env);
    server.goOnline();

    // A different account signs in: it sees nothing and submits nothing.
    expect(listInkRecords(account, env)).toEqual([]);
    expect((await syncInk(account, env)).submitted).toBe(0);
    expect(server.submitted).toHaveLength(1);
    // The first account's pending ink is still preserved under its own id.
    expect(listInkRecords(otherAccount, env)[0]).toMatchObject({
      state: "local",
      accountId: otherAccount,
    });
    // Its own retry converges.
    expect((await syncInk(otherAccount, env)).applied).toBe(1);
  });

  it("restores acknowledged annotations for the same page only", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    const mine = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const elsewhere = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    server.overwrite(mine, payload([pen("s1")]), 3);
    server.rows.set(elsewhere, {
      seq: 1,
      payload: payload([pen("s2")]),
      deleted: true,
    });

    const restored = await restorePageInk(account, scope, env);
    expect(restored).toHaveLength(1);
    expect(restored[0]?.id).toBe(mine);
    expect(restored[0]?.payload.strokes[0]?.id).toBe("s1");

    const record = listInkRecords(account, env).find(
      (r) => r.annotationId === mine,
    )!;
    expect(record).toMatchObject({ state: "synced", seq: 3, source: "server" });
    // Restored ink is not re-uploaded.
    expect((await syncInk(account, env)).submitted).toBe(0);

    // Another layout identity never receives this page's ink.
    const otherScope = { ...scope, layoutId: "layout-b" };
    const none = await restorePageInk(account, otherScope, env);
    expect(none).toEqual([]);
  });

  it("keeps unsynced local ink when a restore arrives for the same page", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    applyPageSnapshot(
      account,
      scope,
      [{ id, payload: payload([pen("local")]) }],
      env,
    );
    server.overwrite(id, payload([pen("remote")]), 1);

    const restored = await restorePageInk(account, scope, env);
    expect(restored).toEqual([]);
    const record = listInkRecords(account, env)[0]!;
    expect(record.payload?.strokes[0]?.id).toBe("local");
    // The server already moved on, so the write is refused rather than
    // overwriting the remote state, and the local ink is kept.
    expect(await syncInk(account, env)).toMatchObject({ stale: 1 });
    expect(listInkRecords(account, env)[0]?.payload?.strokes[0]?.id).toBe(
      "local",
    );
  });

  it("summarizes local, syncing, synced and failed records", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
      ],
      env,
    );
    expect(inkSyncSummary(account, env)).toMatchObject({
      pending: 1,
      synced: 0,
    });
    await syncInk(account, env);
    expect(inkSyncSummary(account, env)).toMatchObject({
      pending: 0,
      synced: 1,
      failed: 0,
    });
  });

  it("preserves other accounts' stored records when writing", async () => {
    const store = storage();
    const server = fakeServer();
    const env = { storage: store, api: server.api, randomId: ids };
    applyPageSnapshot(
      otherAccount,
      scope,
      [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          payload: payload([pen("s1")]),
        },
      ],
      env,
    );
    applyPageSnapshot(
      account,
      scope,
      [
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          payload: payload([pen("s2")]),
        },
      ],
      env,
    );
    expect(listInkRecords(otherAccount, env)).toHaveLength(1);
    expect(listInkRecords(account, env)).toHaveLength(1);
    expect(JSON.parse(store.raw())).toHaveLength(2);
  });
});

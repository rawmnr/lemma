import {
  inkAnnotationPayloadSchema,
  MAX_ANNOTATION_OPS,
  MAX_RESTORE_ANNOTATIONS,
  MAX_RESTORE_BYTES,
  type InkAnchor,
  type InkAnnotation,
  type InkAnnotationAck,
  type InkAnnotationOp,
  type InkAnnotationPayload,
} from "@lemma/contracts";
import { inkApi, ApiError } from "./api";

/**
 * Durable, account-scoped outbox for annotation synchronization (P1.2-D1).
 *
 * The native ink engine stays the local capture source: it persists strokes on
 * the device and hands the web app a snapshot of each page's annotations. This
 * module owns the durable protocol on top of it.
 *
 * Guarantees (see docs/p1-2-d1-annotation-sync.md):
 *  - Immutable operations: the complete `put`/`delete` request is persisted
 *    before its first send and is resent byte-for-byte with the same operation
 *    id, so a lost acknowledgement is a replay rather than a new write.
 *  - Serialized: one drain per account; acknowledgements are fenced to the exact
 *    recorded operation (id and annotation id), and the recorded outcome is
 *    authoritative — a replayed refusal is never treated as success.
 *  - Edits survive in-flight requests: the desired state is separate from the
 *    in-flight operation, and the drain loops until no work remains.
 *  - No lossy snapshots: a snapshot marked incomplete never deletes anything,
 *    and an unencodable payload is reported instead of applied.
 *  - Conflicts are preserved: a rebase requires exact stroke/sample prefix
 *    equality; otherwise the local state and the server copy are both kept and
 *    the failure is visible.
 *  - Account-scoped and origin-scoped: records are bound to their account and
 *    the sync loop only ever reads the current account's records. Pending data is
 *    preserved across logout, revocation and account switching and is never sent
 *    under another identity.
 *  - Storage failures are explicit: a quota or storage error is surfaced to the
 *    caller instead of leaving the learner believing ink was queued.
 */

export const INK_OUTBOX_KEY = "lemma-ink-annotations:v2";

export type InkSyncState = "local" | "syncing" | "synced" | "failed";

export interface InkPageScope {
  documentId: string;
  revisionId: string;
  layoutId: string;
  pageId: string;
}

/** One page's native annotation snapshot, as emitted by the ink bridge. */
export interface NativeAnnotation {
  /** Identity the native shell uses for this annotation (page + anchor + epoch). */
  id: string;
  payload: InkAnnotationPayload;
}

/** Raised when this device cannot durably record the queue. */
export class InkStorageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "InkStorageError";
  }
}

export interface InkRecord extends InkPageScope {
  accountId: string;
  /** Stable identity used by the native shell. */
  nativeId: string;
  /** Server identity; differs from `nativeId` after a tombstoned identity. */
  annotationId: string;
  anchor: InkAnchor;
  /** Last acknowledged server sequence (0 = never synchronized). */
  seq: number;
  /** Latest local state; null means explicitly deleted. */
  payload: InkAnnotationPayload | null;
  deletedAtMs: number | null;
  /** Canonical content (anchor + strokes) of the last acknowledged state. */
  ackedJson: string | null;
  ackedDeleted: boolean;
  /** Complete operation persisted before its first send; resent verbatim. */
  inflight: InkAnnotationOp | null;
  /**
   * Native snapshot number this record's desired state came from. A page is only
   * "handed over" once every record up to a snapshot is server-acknowledged, which
   * is what allows the shell to drop its recoverable copy.
   */
  emitSeq: number;
  source: "native" | "server";
  state: InkSyncState;
  attempts: number;
  /** Session revoked or account disabled: wait for an explicit retry. */
  blocked: boolean;
  /** A refusal the client must not retry by itself. */
  permanent: boolean;
  lastError: string | null;
  /** Server copy kept when a conflict was refused (never silently dropped). */
  remote: { seq: number; json: string } | null;
}

export interface InkSyncSummary {
  pending: number;
  syncing: number;
  synced: number;
  failed: number;
  lastError: string | null;
}

export interface InkApiPort {
  submit: (ops: InkAnnotationOp[]) => Promise<InkAnnotationAck[]>;
  listPage: (
    scope: InkPageScope,
    after: string | null,
  ) => Promise<{ annotations: InkAnnotation[]; nextAfter: string | null }>;
}

interface Env {
  storage: Pick<Storage, "getItem" | "setItem">;
  api: InkApiPort;
  now: () => number;
  randomId: () => string;
}

function defaultEnv(overrides: Partial<Env> = {}): Env {
  return {
    storage:
      overrides.storage ??
      (typeof window !== "undefined" ? window.localStorage : memoryStorage()),
    api: overrides.api ?? {
      submit: inkApi.submit,
      listPage: (scope, after) => inkApi.listPage(scope, after),
    },
    now: overrides.now ?? (() => Date.now()),
    randomId:
      overrides.randomId ??
      (() =>
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : fallbackUuid()),
  };
}

const memory = new Map<string, string>();
function memoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  return {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => {
      memory.set(key, value);
    },
  };
}

function fallbackUuid(): string {
  const hex = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < 32; i += 1) {
    out += hex[Math.floor(Math.random() * 16)];
    if (i === 7 || i === 11 || i === 15 || i === 19) out += "-";
  }
  return out;
}

/** Deterministic JSON: keys sorted, so equal content compares equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * Content identity of one annotation: anchor + ordered strokes. Timestamps and
 * ids are excluded so a re-emitted but unchanged page is not a new write, which
 * is what makes stable capture timestamps meaningful.
 */
export function contentJson(payload: InkAnnotationPayload): string {
  return canonicalJson({ anchor: payload.anchor, strokes: payload.strokes });
}

function isRecord(value: unknown): value is InkRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<InkRecord>;
  return (
    typeof record.accountId === "string" &&
    typeof record.nativeId === "string" &&
    typeof record.annotationId === "string" &&
    typeof record.documentId === "string" &&
    typeof record.revisionId === "string" &&
    typeof record.layoutId === "string" &&
    typeof record.pageId === "string" &&
    typeof record.seq === "number" &&
    (record.state === "local" ||
      record.state === "syncing" ||
      record.state === "synced" ||
      record.state === "failed")
  );
}

function normalizeRecord(record: InkRecord): InkRecord {
  return {
    ...record,
    permanent: record.permanent === true,
    blocked: record.blocked === true,
    inflight: record.inflight ?? null,
    remote: record.remote ?? null,
    attempts: record.attempts ?? 0,
    lastError: record.lastError ?? null,
    ackedJson: record.ackedJson ?? null,
    ackedDeleted: record.ackedDeleted === true,
    deletedAtMs: record.deletedAtMs ?? null,
    anchor: record.anchor ?? { kind: "page" },
    source: record.source === "server" ? "server" : "native",
    payload: record.payload ?? null,
    nativeId: record.nativeId ?? record.annotationId,
    annotationId: record.annotationId ?? record.nativeId,
    emitSeq: typeof record.emitSeq === "number" ? record.emitSeq : 0,
  };
}

/** All records for one account. Other accounts' records are never returned. */
export function listInkRecords(
  accountId: string,
  env: Partial<Env> = {},
): InkRecord[] {
  if (!accountId) return [];
  const resolved = defaultEnv(env);
  let raw: string | null;
  try {
    raw = resolved.storage.getItem(INK_OUTBOX_KEY);
  } catch (cause) {
    // Unreadable storage is not an empty queue: refusing to continue keeps the
    // stored operations intact instead of overwriting them with nothing.
    throw new InkStorageError(
      "This device cannot read the annotation queue (storage unavailable).",
      { cause },
    );
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new InkStorageError(
      "The annotation queue on this device is unreadable; it was left untouched.",
      { cause },
    );
  }
  if (!Array.isArray(parsed)) {
    throw new InkStorageError(
      "The annotation queue on this device has an unknown shape; it was left untouched.",
    );
  }
  return parsed
    .filter(isRecord)
    .filter((record) => record.accountId === accountId)
    .map(normalizeRecord);
}

/**
 * Replaces exactly one account's records, leaving every other account's stored
 * records untouched (they are preserved for their own identity). Throws
 * [InkStorageError] when the write cannot be made durable, so callers never
 * report a queued write that is not actually recorded.
 */
function writeInkRecords(
  accountId: string,
  records: InkRecord[],
  env: Partial<Env> = {},
): void {
  const resolved = defaultEnv(env);
  let others: unknown[] = [];
  try {
    const raw = resolved.storage.getItem(INK_OUTBOX_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) {
      others = parsed.filter(
        (entry) =>
          !isRecord(entry) || (entry as InkRecord).accountId !== accountId,
      );
    }
  } catch {
    others = [];
  }
  try {
    resolved.storage.setItem(
      INK_OUTBOX_KEY,
      JSON.stringify([...others, ...records]),
    );
  } catch (cause) {
    throw new InkStorageError(
      "This device cannot store the annotation queue (storage unavailable or full).",
      { cause },
    );
  }
}

export function pageKeyOf(scope: InkPageScope): string {
  return `${scope.documentId}/${scope.revisionId}/${scope.layoutId}/${scope.pageId}`;
}

function sameScope(record: InkPageScope, scope: InkPageScope): boolean {
  return (
    record.documentId === scope.documentId &&
    record.revisionId === scope.revisionId &&
    record.layoutId === scope.layoutId &&
    record.pageId === scope.pageId
  );
}

/** True when the record still has work the server has not acknowledged. */
export function isDirty(record: InkRecord): boolean {
  if (record.payload === null) return !record.ackedDeleted;
  return contentJson(record.payload) !== record.ackedJson;
}

function due(record: InkRecord): boolean {
  return (
    !record.permanent &&
    !record.blocked &&
    (record.inflight !== null || isDirty(record))
  );
}

function buildOp(record: InkRecord, opId: string): InkAnnotationOp {
  const base = {
    opId,
    documentId: record.documentId,
    revisionId: record.revisionId,
    layoutId: record.layoutId,
    pageId: record.pageId,
    annotationId: record.annotationId,
    baseSeq: record.seq,
  };
  if (record.payload === null) {
    return {
      ...base,
      kind: "delete",
      deletedAtMs: record.deletedAtMs ?? 0,
    };
  }
  return { ...base, kind: "put", payload: record.payload };
}

/**
 * Records one native page snapshot.
 *
 * `emitSeq` is the native snapshot number and `complete` is the shell's promise
 * that nothing was clipped. Only a complete snapshot can delete, a tombstoned
 * server identity is never resurrected under a fresh id, and reverting to the
 * acknowledged content really reverts the desired state.
 */
export function applyPageSnapshot(
  accountId: string,
  scope: InkPageScope,
  annotations: readonly NativeAnnotation[],
  options: { complete: boolean; emitSeq?: number } = { complete: false },
  env: Partial<Env> = {},
): InkRecord[] {
  if (!accountId) return [];
  const resolved = defaultEnv(env);
  const records = listInkRecords(accountId, env);
  const now = resolved.now();
  const emitSeq = options.complete ? options.emitSeq ?? 0 : 0;
  const seenNativeIds = new Set<string>();

  for (const annotation of annotations) {
    const payload = inkAnnotationPayloadSchema.parse(annotation.payload);
    seenNativeIds.add(annotation.id);
    const content = contentJson(payload);
    const existing = records.find(
      (record) => record.nativeId === annotation.id && sameScope(record, scope),
    );
    if (existing && existing.ackedDeleted) {
      // A tombstone is final for that identity. Cached ink reappearing under it is
      // stale, so it is preserved visibly and *never* re-sent under a new id: only
      // genuinely new capture (a new page epoch on the device) may sync again.
      existing.payload = normalizePayload(payload, existing.payload);
      existing.anchor = payload.anchor;
      existing.permanent = true;
      existing.state = "failed";
      existing.lastError =
        "This annotation was deleted on the server; clear the page to keep new ink.";
      continue;
    }
    if (!existing) {
      records.push({
        accountId,
        nativeId: annotation.id,
        // The native id is already a stable uuid scoped to owner, page, anchor and
        // page epoch, so it is the server identity too.
        annotationId: annotation.id,
        ...scope,
        anchor: payload.anchor,
        seq: 0,
        payload: normalizePayload(payload, null),
        deletedAtMs: null,
        source: "native",
        ackedJson: null,
        ackedDeleted: false,
        inflight: null,
        emitSeq,
        state: "local",
        attempts: 0,
        blocked: false,
        lastError: null,
        permanent: false,
        remote: null,
      });
      continue;
    }
    // Once the shell holds this annotation again it is locally known: an explicit
    // deletion must synchronize for restored ink too.
    existing.source = "native";
    if (existing.ackedJson === content && !existing.inflight) {
      // Reverting to the acknowledged content is a real change of intent: the desired
      // state follows the shell, otherwise an abandoned edit would still be sent.
      existing.payload = normalizePayload(payload, existing.payload);
      existing.anchor = payload.anchor;
      existing.permanent = false;
      existing.lastError = null;
      if (existing.state !== "syncing") existing.state = "synced";
      existing.emitSeq = Math.max(existing.emitSeq, emitSeq);
      continue;
    }
    if (existing.state !== "syncing") {
      existing.state = "local";
      existing.permanent = false;
      existing.lastError = null;
    }
    existing.payload = normalizePayload(payload, existing.payload);
    existing.anchor = payload.anchor;
    existing.deletedAtMs = null;
    existing.emitSeq = Math.max(existing.emitSeq, emitSeq);
  }

  if (options.complete) {
    for (const record of records) {
      if (!sameScope(record, scope)) continue;
      if (record.source !== "native") continue;
      if (seenNativeIds.has(record.nativeId)) continue;
      if (record.payload === null) continue;
      record.payload = null;
      record.deletedAtMs = now;
      record.emitSeq = Math.max(record.emitSeq, emitSeq);
      if (record.state !== "syncing") {
        record.state = "local";
        record.permanent = false;
        record.lastError = null;
      }
    }
  }

  writeInkRecords(accountId, records, env);
  if (emitSeq > 0) {
    // Recorded only after the snapshot is durable, and only for a complete one.
    const key = `${accountId}|${pageKeyOf(scope)}`;
    answered.set(key, Math.max(answered.get(key) ?? 0, emitSeq));
  }
  return records.filter(
    (record) =>
      sameScope(record, scope) && (isDirty(record) || record.inflight),
  );
}

/** Highest native snapshot whose whole page state the server acknowledged. */
export function committedEmitSeq(
  accountId: string,
  scope: InkPageScope,
  env: Partial<Env> = {},
  options: { acceptedEmitSeq?: number } = {},
): number {
  if (!accountId) return 0;
  const records = listInkRecords(accountId, env).filter((record) =>
    sameScope(record, scope),
  );
  const answeredSeq = answered.get(`${accountId}|${pageKeyOf(scope)}`) ?? 0;
  const accepted = options.acceptedEmitSeq ?? 0;
  // A page is committed only when the whole page state is: no record is dirty,
  // conflicted, blocked or in flight, and every record was acknowledged for the
  // exact content it holds. A missing record is never evidence of success.
  const converged =
    records.every(
      (record) =>
        serverAcked(record) && !isDirty(record) && record.inflight === null,
    ) && accepted > 0 && answeredSeq >= accepted;
  return converged ? accepted : 0;
}

/** The server stored (or tombstoned) this record's current state. */
function serverAcked(record: InkRecord): boolean {
  if (record.state !== "synced" || record.inflight !== null) return false;
  return record.ackedDeleted || record.seq > 0;
}

/**
 * Everything the server has not accepted yet, as one portable document. Native
 * mirrors it into the account scope, so losing browser storage cannot lose the
 * only unsent operation. Synced records are omitted: they carry no obligation.
 */
export function exportOutbox(
  accountId: string,
  env: Partial<Env> = {},
): string {
  const records = listInkRecords(accountId, env).filter(
    (record) => !serverAcked(record) || record.inflight !== null,
  );
  return JSON.stringify({ version: 1, accountId, records });
}

/**
 * Merges a mirrored outbox back after browser storage was lost. Existing local
 * records always win: this may only add work, never overwrite newer state.
 */
export function importOutbox(
  accountId: string,
  raw: string | null,
  env: Partial<Env> = {},
): number {
  if (!accountId || !raw) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  if (!parsed || typeof parsed !== "object") return 0;
  const incoming = (parsed as { records?: unknown }).records;
  if (!Array.isArray(incoming)) return 0;
  const records = listInkRecords(accountId, env);
  let added = 0;
  for (const candidate of incoming) {
    if (!isRecord(candidate)) continue;
    const record = normalizeRecord(candidate);
    if (record.accountId !== accountId) continue;
    const known = records.find(
      (existing) =>
        existing.nativeId === record.nativeId &&
        sameScope(existing, record) &&
        existing.accountId === accountId,
    );
    if (known) continue;
    records.push(record);
    added += 1;
  }
  if (added > 0) writeInkRecords(accountId, records, env);
  return added;
}

/** Preserves the stable capture timestamp and only moves `updatedAtMs` forward. */
function normalizePayload(
  incoming: InkAnnotationPayload,
  existing: InkAnnotationPayload | null,
): InkAnnotationPayload {
  if (!existing) return incoming;
  return {
    ...incoming,
    createdAtMs: Math.min(existing.createdAtMs, incoming.createdAtMs),
    updatedAtMs: Math.max(existing.updatedAtMs, incoming.updatedAtMs),
  };
}

export interface InkSyncResult {
  submitted: number;
  applied: number;
  stale: number;
  rejected: number;
  replayed: number;
  failed: boolean;
}

const EMPTY_RESULT: InkSyncResult = {
  submitted: 0,
  applied: 0,
  stale: 0,
  rejected: 0,
  replayed: 0,
  failed: false,
};

/** One drain per account: concurrent callers join the running one. */
const drains = new Map<string, Promise<InkSyncResult>>();

/** Last native snapshot number answered per account|page, even with no records. */
const answered = new Map<string, number>();

/** Per-account session generation: a logout or origin switch stops the drain. */
const sessions = new Map<string, number>();

/**
 * Cancels the running drain of this account and fences everything it would do
 * afterwards (storage writes, native delivery). Called on logout, account switch
 * and server-origin switch.
 */
export function stopInkSync(accountId: string): void {
  if (!accountId) return;
  sessions.set(accountId, (sessions.get(accountId) ?? 0) + 1);
  answered.clear();
}

/**
 * Sends every pending operation of this account, one batch at a time, until no
 * due work remains (including edits made while a request was in flight). Never
 * throws: transport failures leave the persisted operation in place so the retry
 * is a replay of the same bytes.
 */
export function syncInk(
  accountId: string,
  env: Partial<Env> = {},
): Promise<InkSyncResult> {
  if (!accountId) return Promise.resolve({ ...EMPTY_RESULT });
  const running = drains.get(accountId);
  if (running) return running;
  const session = sessions.get(accountId) ?? 0;
  const run = drain(
    accountId,
    env,
    () => (sessions.get(accountId) ?? 0) === session,
  ).finally(() => {
    if (drains.get(accountId) === run) drains.delete(accountId);
  });
  drains.set(accountId, run);
  return run;
}

const MAX_DRAIN_ROUNDS = 8;
/** Hard ceiling on drain rounds, so a large backlog still terminates. */
const MAX_DRAIN_BACKLOG = 32;

async function drain(
  accountId: string,
  env: Partial<Env>,
  live: () => boolean,
): Promise<InkSyncResult> {
  const resolved = defaultEnv(env);
  const total: InkSyncResult = { ...EMPTY_RESULT };
  let rounds = 0;
  for (;;) {
    // A logout, account switch or origin switch stops the whole drain here.
    if (!live()) return total;
    rounds += 1;
    // Reload after every await: an in-flight request must never write back a
    // snapshot of state that the learner has since changed.
    const records = listInkRecords(accountId, env);
    const batch = records.filter(due).slice(0, MAX_ANNOTATION_OPS);
    if (batch.length === 0) break;
    if (rounds > MAX_DRAIN_ROUNDS * MAX_DRAIN_BACKLOG) break;
    for (const record of batch) {
      // Persist the complete immutable operation before it is sent. A retry
      // after a lost acknowledgement resends exactly these bytes.
      record.inflight ??= buildOp(record, resolved.randomId());
      record.state = "syncing";
    }
    try {
      writeInkRecords(accountId, records, env);
    } catch {
      total.failed = true;
      return total;
    }
    const ops = batch.map((record) => record.inflight!);
    total.submitted += ops.length;

    let acks: InkAnnotationAck[];
    try {
      acks = await resolved.api.submit(ops);
    } catch (error) {
      if (!live()) return total;
      applyTransportFailure(accountId, ops, error, env);
      total.failed = true;
      return total;
    }
    if (!live()) return total;
    const counts = applyAcks(accountId, ops, acks, env);
    total.applied += counts.applied;
    total.stale += counts.stale;
    total.rejected += counts.rejected;
    total.replayed += counts.replayed;
    if (acks.length === 0) break;
  }
  return total;
}

function applyTransportFailure(
  accountId: string,
  ops: InkAnnotationOp[],
  error: unknown,
  env: Partial<Env>,
): void {
  const blocked =
    error instanceof ApiError && (error.status === 401 || error.status === 403);
  const message =
    error instanceof Error ? error.message : "Ink synchronization failed";
  const sent = new Set(ops.map((op) => op.opId));
  const records = listInkRecords(accountId, env);
  for (const record of records) {
    if (!record.inflight || !sent.has(record.inflight.opId)) continue;
    record.state = blocked ? "failed" : "local";
    record.blocked = blocked;
    record.attempts += 1;
    record.lastError = message;
  }
  try {
    writeInkRecords(accountId, records, env);
  } catch {
    // The queued operation is already durable on the device; nothing was lost.
  }
}

/**
 * Applies acknowledgements, fenced to the exact recorded operation. The server
 * outcome is authoritative: a replayed stale or rejected operation is a refusal,
 * never a success.
 */
function applyAcks(
  accountId: string,
  ops: InkAnnotationOp[],
  acks: InkAnnotationAck[],
  env: Partial<Env>,
): Pick<InkSyncResult, "applied" | "stale" | "rejected" | "replayed"> {
  const counts = { applied: 0, stale: 0, rejected: 0, replayed: 0 };
  const byOp = new Map(acks.map((ack) => [ack.opId, ack]));
  const records = listInkRecords(accountId, env);
  for (const record of records) {
    const inflight = record.inflight;
    if (!inflight) continue;
    const ack = byOp.get(inflight.opId);
    if (!ack) continue;
    // Fence: only the exact operation this record sent may settle it.
    if (ack.annotationId !== inflight.annotationId) continue;
    if (
      !ops.some((op) => op.opId === inflight.opId && op.kind === inflight.kind)
    ) {
      continue;
    }
    if (ack.replayed) counts.replayed += 1;
    if (ack.outcome === "applied") {
      record.seq = ack.seq;
      record.ackedJson =
        inflight.kind === "put" ? contentJson(inflight.payload) : null;
      record.ackedDeleted = inflight.kind === "delete";
      record.inflight = null;
      record.attempts = 0;
      record.permanent = false;
      record.blocked = false;
      record.lastError = null;
      record.remote = null;
      record.state = isDirty(record) ? "local" : "synced";
      counts.applied += 1;
    } else {
      record.inflight = null;
      record.state = "failed";
      record.permanent = true;
      record.attempts += 1;
      record.lastError =
        ack.reason ??
        (ack.outcome === "stale"
          ? "Newer annotation version on the server."
          : "The server refused this annotation.");
      if (ack.outcome === "stale") counts.stale += 1;
      else counts.rejected += 1;
    }
  }
  try {
    writeInkRecords(accountId, records, env);
  } catch {
    // A lost acknowledgement is safe: the retry replays the same operation id.
  }
  return counts;
}

/**
 * Exact prefix comparison, used only to decide whether a rebase to a newer
 * server sequence is safe. Every stroke of the server snapshot must appear
 * identically (id, tool, page order, every sample with its time and pressure) at
 * the same position in the local history.
 */
function isExactPrefix(
  local: InkAnnotationPayload,
  server: InkAnnotationPayload | null,
): boolean {
  if (!server) return true;
  if (canonicalJson(local.anchor) !== canonicalJson(server.anchor))
    return false;
  if (local.createdAtMs > server.createdAtMs) return false;
  if (local.strokes.length < server.strokes.length) return false;
  for (let index = 0; index < server.strokes.length; index += 1) {
    if (
      canonicalJson(local.strokes[index]) !==
      canonicalJson(server.strokes[index])
    ) {
      return false;
    }
  }
  return true;
}

const MAX_RESTORE_PAGES = 40;

/** Reads every annotation of one page identity, following the cursor. */
async function readPageAnnotations(
  env: Env,
  scope: InkPageScope,
): Promise<InkAnnotation[]> {
  const all: InkAnnotation[] = [];
  let after: string | null = null;
  for (let guard = 0; guard < MAX_RESTORE_PAGES; guard += 1) {
    const page = await env.api.listPage(scope, after);
    all.push(...page.annotations);
    after = page.nextAfter;
    if (after === null) return all;
  }
  throw new Error("The server did not finish listing this page's annotations.");
}

/**
 * Restores the acknowledged annotations of one page from the server and merges
 * them into the outbox. Unsynced local ink is never overwritten: a rebase needs
 * exact prefix equality, otherwise both states are kept and the conflict is
 * reported. Returns the payloads to hand back to the native overlay, oldest
 * first, or an empty list when the page cannot be restored.
 */
export async function restorePageInk(
  accountId: string,
  scope: InkPageScope,
  env: Partial<Env> = {},
  isLive: () => boolean = () => true,
): Promise<{ annotations: NativeAnnotation[]; error: string | null }> {
  if (!accountId) return { annotations: [], error: null };
  const resolved = defaultEnv(env);
  const session = sessions.get(accountId) ?? 0;
  const live = () => isLive() && (sessions.get(accountId) ?? 0) === session;
  let stored: InkAnnotation[];
  try {
    stored = await readPageAnnotations(resolved, scope);
  } catch (error) {
    return {
      annotations: [],
      error:
        error instanceof Error
          ? error.message
          : "The server could not list this page's annotations.",
    };
  }
  if (!live()) {
    // The session or the reading scope changed while the request was open: the
    // server copy is dropped rather than written into another identity's storage.
    return { annotations: [], error: null };
  }
  // Reload after the network round trip: only current records are touched.
  const records = listInkRecords(accountId, env);
  const restored: InkAnnotation[] = [];
  let error: string | null = null;

  for (const annotation of stored) {
    if (annotation.deleted || !annotation.payload) {
      const record = records.find(
        (candidate) =>
          candidate.annotationId === annotation.id &&
          sameScope(candidate, scope),
      );
      if (!record) continue;
      if (isDirty(record) || record.inflight) {
        // The server deleted ink this client still holds locally: refuse and
        // keep both states instead of silently discarding the local write.
        record.permanent = true;
        record.state = "failed";
        record.lastError = "This annotation was deleted on the server.";
        error = record.lastError;
        continue;
      }
      record.payload = null;
      record.ackedDeleted = true;
      record.ackedJson = null;
      record.seq = annotation.seq;
      record.state = "synced";
      record.permanent = false;
      continue;
    }

    const record = records.find(
      (candidate) =>
        (candidate.annotationId === annotation.id ||
          candidate.nativeId === annotation.id) &&
        sameScope(candidate, scope),
    );
    if (record && (isDirty(record) || record.inflight)) {
      if (
        record.payload !== null &&
        isExactPrefix(record.payload, annotation.payload)
      ) {
        // Safe: the local history strictly extends the server's, so rebasing the
        // base sequence cannot destroy remote ink.
        record.seq = annotation.seq;
        record.ackedJson = contentJson(annotation.payload);
        record.ackedDeleted = false;
        record.permanent = false;
        record.lastError = null;
        if (!record.inflight) record.state = "local";
      } else {
        record.remote = {
          seq: annotation.seq,
          json: contentJson(annotation.payload),
        };
        record.permanent = true;
        record.state = "failed";
        record.lastError =
          "This page has a different annotation on the server; nothing was overwritten.";
        error = record.lastError;
      }
      continue;
    }
    if (record) {
      if (annotation.seq < record.seq) continue;
      record.payload = annotation.payload;
      record.anchor = annotation.payload.anchor;
      record.seq = annotation.seq;
      record.ackedJson = contentJson(annotation.payload);
      record.ackedDeleted = false;
      record.inflight = null;
      record.state = "synced";
      record.permanent = false;
      record.blocked = false;
      record.lastError = null;
      record.remote = null;
      restored.push(annotation);
      continue;
    }
    records.push({
      accountId,
      nativeId: annotation.id,
      annotationId: annotation.id,
      ...scope,
      anchor: annotation.payload.anchor,
      seq: annotation.seq,
      payload: annotation.payload,
      deletedAtMs: null,
      source: "server",
      ackedJson: contentJson(annotation.payload),
      ackedDeleted: false,
      inflight: null,
      emitSeq: 0,
      state: "synced",
      attempts: 0,
      blocked: false,
      lastError: null,
      permanent: false,
      remote: null,
    });
    restored.push(annotation);
  }

  if (!live()) return { annotations: [], error: null };
  writeInkRecords(accountId, records, env);
  return {
    annotations: restored.map((annotation) => ({
      id: annotation.id,
      payload: annotation.payload!,
    })),
    error,
  };
}

/**
 * Explicit retry: rebases the records a refusal left failed onto the current
 * server state, but only where that cannot destroy newer ink (exact prefix, or a
 * remote tombstone). Conflicting states are preserved and reported.
 */
export async function retryInkSync(
  accountId: string,
  env: Partial<Env> = {},
): Promise<InkSyncResult> {
  if (!accountId) return { ...EMPTY_RESULT };
  const resolved = defaultEnv(env);
  const before = listInkRecords(accountId, env);
  const failed = before.filter(
    (record) => record.state === "failed" || record.blocked,
  );
  if (failed.length === 0) return syncInk(accountId, env);

  const scopes = new Map<string, InkPageScope>();
  for (const record of failed) {
    scopes.set(pageKeyOf(record), {
      documentId: record.documentId,
      revisionId: record.revisionId,
      layoutId: record.layoutId,
      pageId: record.pageId,
    });
  }
  const server = new Map<string, InkAnnotation>();
  try {
    for (const scope of scopes.values()) {
      for (const annotation of await readPageAnnotations(resolved, scope)) {
        server.set(annotation.id, annotation);
      }
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Ink synchronization failed";
    const records = listInkRecords(accountId, env);
    for (const record of records) {
      if (record.state !== "failed") continue;
      record.lastError = message;
    }
    writeInkRecords(accountId, records, env);
    return { ...EMPTY_RESULT, failed: true };
  }

  // Reload after the network round trip and mutate only current records.
  const records = listInkRecords(accountId, env);
  for (const record of records) {
    if (record.state !== "failed" && !record.blocked) continue;
    record.blocked = false;
    const stored = server.get(record.annotationId);
    if (record.payload === null) {
      if (stored && !stored.deleted) {
        record.permanent = true;
        record.lastError =
          "Newer ink exists on the server; this deletion was not retried.";
        continue;
      }
      record.seq = stored?.seq ?? 0;
      record.inflight = null;
      record.permanent = false;
      record.state = "local";
      record.lastError = null;
      continue;
    }
    if (stored?.deleted) {
      record.permanent = true;
      record.lastError = "The server holds a newer deletion for this ink.";
      continue;
    }
    if (!isExactPrefix(record.payload, stored?.payload ?? null)) {
      record.remote = stored?.payload
        ? { seq: stored.seq, json: contentJson(stored.payload) }
        : null;
      record.permanent = true;
      record.lastError =
        "Newer ink exists on the server; this version was not retried.";
      continue;
    }
    record.seq = stored?.seq ?? 0;
    record.ackedJson = stored?.payload ? contentJson(stored.payload) : null;
    record.inflight = null;
    record.permanent = false;
    record.state = "local";
    record.lastError = null;
    record.remote = null;
  }
  writeInkRecords(accountId, records, env);
  return syncInk(accountId, env);
}

/**
 * Splits the restored payloads into bridge-sized chunks. `last` marks the end so
 * the native side applies the accumulated page exactly once, atomically.
 */
export function restoreChunks(
  annotations: readonly NativeAnnotation[],
): { annotations: NativeAnnotation[]; last: boolean }[] {
  const chunks: { annotations: NativeAnnotation[]; last: boolean }[] = [];
  let current: NativeAnnotation[] = [];
  let bytes = 0;
  for (const annotation of annotations) {
    const size = JSON.stringify(annotation).length;
    if (
      current.length > 0 &&
      (current.length >= MAX_RESTORE_ANNOTATIONS ||
        bytes + size > MAX_RESTORE_BYTES)
    ) {
      chunks.push({ annotations: current, last: false });
      current = [];
      bytes = 0;
    }
    current.push(annotation);
    bytes += size;
  }
  if (current.length > 0) chunks.push({ annotations: current, last: false });
  if (chunks.length === 0) return [];
  chunks[chunks.length - 1]!.last = true;
  return chunks;
}

export function inkSyncSummary(
  accountId: string,
  env: Partial<Env> = {},
): InkSyncSummary {
  const records = listInkRecords(accountId, env);
  const summary: InkSyncSummary = {
    pending: 0,
    syncing: 0,
    synced: 0,
    failed: 0,
    lastError: null,
  };
  for (const record of records) {
    if (record.state === "failed") {
      summary.failed += 1;
      summary.lastError = record.lastError ?? summary.lastError;
    } else if (record.state === "syncing") {
      summary.syncing += 1;
    } else if (
      record.state === "local" &&
      (isDirty(record) || record.inflight)
    ) {
      summary.pending += 1;
    } else {
      summary.synced += 1;
    }
  }
  return summary;
}

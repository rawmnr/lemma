import {
  inkAnnotationPayloadSchema,
  MAX_ANNOTATION_OPS,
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
 * module owns the small durable protocol on top of it.
 *
 * Guarantees:
 *  - Durable across restarts and outages: every record and its in-flight
 *    operation (client-generated `opId`) live in browser storage under one
 *    `lemma-ink-annotations:v1` key, bound to the owning account id.
 *  - Idempotent: an operation keeps its `opId` until it is acknowledged, so a
 *    lost acknowledgement or a repeated submission returns the server's stored
 *    result instead of applying the ink twice.
 *  - Account-scoped: every read and write filters by account id, so pending
 *    private ink is preserved across logout, revocation and account switching
 *    but is never exposed to, or synchronized under, another identity.
 *  - Stale-safe: a put/delete is refused by the server when its `baseSeq` does
 *    not match the stored sequence. The client then marks the record failed and
 *    only rebases it on an explicit retry, and only when the local snapshot is a
 *    safe prefix-superset of the server version. A destructive operation is
 *    never rebased automatically.
 *  - Off the ink path: enqueueing is synchronous storage work; all network work
 *    happens in `syncInk`, which never blocks capture.
 */

export const INK_OUTBOX_KEY = "lemma-ink-annotations:v1";

export type InkSyncState = "local" | "syncing" | "synced" | "failed";

export interface InkPageScope {
  documentId: string;
  revisionId: string;
  layoutId: string;
  pageId: string;
}

/** One page's native annotation snapshot, as emitted by the ink bridge. */
export interface NativeAnnotation {
  id: string;
  payload: InkAnnotationPayload;
}

interface InFlight {
  opId: string;
  kind: "put" | "delete";
  /** Canonical JSON of the payload this operation carries (null for delete). */
  json: string | null;
}

export interface InkRecord extends InkPageScope {
  accountId: string;
  annotationId: string;
  anchor: InkAnchor;
  /** Last acknowledged server sequence (0 = never synchronized). */
  seq: number;
  /** Latest local state; null means explicitly deleted. */
  payload: InkAnnotationPayload | null;
  deletedAtMs: number | null;
  source: "native" | "server";
  /** Canonical JSON of the payload the server acknowledged (null for never). */
  ackedJson: string | null;
  ackedDeleted: boolean;
  inflight: InFlight | null;
  state: InkSyncState;
  attempts: number;
  /** Session revoked or account disabled: wait for an explicit retry. */
  blocked: boolean;
  lastError: string | null;
  /** A refusal the client must not retry by itself (stale/rejected). */
  permanent: boolean;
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
  list: (documentId: string, revisionId: string) => Promise<InkAnnotation[]>;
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
    api: overrides.api ?? inkApi,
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

function isRecord(value: unknown): value is InkRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<InkRecord>;
  return (
    typeof record.accountId === "string" &&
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
  } catch {
    return [];
  }
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(isRecord)
    .filter((record) => record.accountId === accountId)
    .map((record) => ({
      ...record,
      permanent: record.permanent === true,
      inflight: record.inflight ?? null,
      attempts: record.attempts ?? 0,
      blocked: record.blocked === true,
      lastError: record.lastError ?? null,
      ackedJson: record.ackedJson ?? null,
      ackedDeleted: record.ackedDeleted === true,
      deletedAtMs: record.deletedAtMs ?? null,
      source: record.source === "server" ? "server" : "native",
    }));
}

/**
 * Replaces exactly one account's records, leaving every other account's stored
 * records untouched (they are preserved for their own identity).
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
  } catch {
    /* storage unavailable: the native device copy remains authoritative */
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
  return canonicalJson(record.payload) !== record.ackedJson;
}

/**
 * Applies one native page snapshot to the outbox.
 *
 * New or changed annotations become pending `put` operations. Annotations this
 * client previously created on the page and that are missing from the snapshot
 * become explicit `delete` operations (Clear ink, erased to nothing, or an
 * anchor that disappeared). Server-restored records are never tombstoned this
 * way: this client did not create that ink, so it must not destroy it.
 */
export function applyPageSnapshot(
  accountId: string,
  scope: InkPageScope,
  annotations: readonly NativeAnnotation[],
  env: Partial<Env> = {},
): InkRecord[] {
  if (!accountId) return [];
  const resolved = defaultEnv(env);
  const records = listInkRecords(accountId, env);
  const now = resolved.now();
  const seen = new Set<string>();

  for (const annotation of annotations) {
    const payload = inkAnnotationPayloadSchema.parse(annotation.payload);
    seen.add(annotation.id);
    const existing = records.find(
      (record) =>
        record.annotationId === annotation.id && sameScope(record, scope),
    );
    const json = canonicalJson(payload);
    if (!existing) {
      records.push({
        accountId,
        annotationId: annotation.id,
        ...scope,
        anchor: payload.anchor,
        seq: 0,
        payload,
        deletedAtMs: null,
        source: "native",
        ackedJson: null,
        ackedDeleted: false,
        inflight: null,
        state: "local",
        attempts: 0,
        blocked: false,
        lastError: null,
        permanent: false,
      });
      continue;
    }
    if (existing.ackedJson === json && !existing.inflight) continue;
    existing.payload = payload;
    existing.anchor = payload.anchor;
    existing.deletedAtMs = null;
    if (existing.state !== "syncing") {
      existing.state = "local";
      existing.permanent = false;
      existing.lastError = null;
    }
  }

  for (const record of records) {
    if (!sameScope(record, scope)) continue;
    if (record.source !== "native") continue;
    if (seen.has(record.annotationId)) continue;
    if (record.payload === null) continue;
    record.payload = null;
    record.deletedAtMs = now;
    if (record.state !== "syncing") {
      record.state = "local";
      record.permanent = false;
      record.lastError = null;
    }
  }

  writeInkRecords(accountId, records, env);
  return records.filter(
    (record) =>
      sameScope(record, scope) && (isDirty(record) || record.inflight),
  );
}

function toOp(record: InkRecord, opId: string): InkAnnotationOp {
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

export interface InkSyncResult {
  submitted: number;
  applied: number;
  duplicates: number;
  stale: number;
  rejected: number;
  failed: boolean;
}

/**
 * Sends every pending operation of this account, oldest first, one batch at a
 * time. Never throws: transport failures leave the records pending with a
 * bounded backoff, and their `opId` is kept so the retry is idempotent.
 */
export async function syncInk(
  accountId: string,
  env: Partial<Env> = {},
): Promise<InkSyncResult> {
  const result: InkSyncResult = {
    submitted: 0,
    applied: 0,
    duplicates: 0,
    stale: 0,
    rejected: 0,
    failed: false,
  };
  if (!accountId) return result;
  const resolved = defaultEnv(env);
  const records = listInkRecords(accountId, env);
  const due = records.filter(
    (record) =>
      !record.permanent &&
      !record.blocked &&
      (record.inflight !== null || isDirty(record)),
  );
  if (due.length === 0) return result;

  const batch = due.slice(0, MAX_ANNOTATION_OPS);
  for (const record of batch) {
    // A record with an in-flight operation keeps the same opId: a lost
    // acknowledgement is retried idempotently instead of applying ink twice.
    record.inflight ??= {
      opId: resolved.randomId(),
      kind: record.payload === null ? "delete" : "put",
      json: record.payload === null ? null : canonicalJson(record.payload),
    };
    record.state = "syncing";
  }
  writeInkRecords(accountId, records, env);

  const ops = batch.map((record) => toOp(record, record.inflight!.opId));
  result.submitted = ops.length;

  let acks: InkAnnotationAck[];
  try {
    acks = await resolved.api.submit(ops);
  } catch (error) {
    const blocked =
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403);
    const message =
      error instanceof Error ? error.message : "Ink synchronization failed";
    const latest = listInkRecords(accountId, {
      ...env,
      storage: resolved.storage,
    });
    for (const record of latest) {
      if (record.state !== "syncing") continue;
      record.state = blocked ? "failed" : "local";
      record.attempts += 1;
      record.blocked = blocked;
      record.lastError = message;
    }
    writeInkRecords(accountId, latest, env);
    result.failed = true;
    return result;
  }

  const byOp = new Map(acks.map((ack) => [ack.opId, ack]));
  const latest = listInkRecords(accountId, env);
  for (const record of latest) {
    if (record.state !== "syncing" || !record.inflight) continue;
    const ack = byOp.get(record.inflight.opId);
    if (!ack) continue;
    if (ack.outcome === "applied" || ack.outcome === "duplicate") {
      record.seq = ack.seq;
      record.ackedJson = record.inflight.json;
      record.ackedDeleted = record.inflight.kind === "delete";
      record.inflight = null;
      record.attempts = 0;
      record.permanent = false;
      record.lastError = null;
      record.state = isDirty(record) ? "local" : "synced";
      if (ack.outcome === "applied") result.applied += 1;
      else result.duplicates += 1;
    } else if (ack.outcome === "stale") {
      record.inflight = null;
      record.state = "failed";
      record.permanent = true;
      record.attempts += 1;
      record.lastError =
        ack.reason ?? "Newer annotation version on the server.";
      result.stale += 1;
    } else {
      record.inflight = null;
      record.state = "failed";
      record.permanent = true;
      record.attempts += 1;
      record.lastError = ack.reason ?? "The server refused this annotation.";
      result.rejected += 1;
    }
  }
  writeInkRecords(accountId, latest, env);
  return result;
}

function isPrefixSuperset(
  local: InkAnnotationPayload,
  server: InkAnnotationPayload | null,
): boolean {
  if (!server) return true;
  if (local.anchor.kind !== server.anchor.kind) return false;
  if (
    local.anchor.kind === "block" &&
    server.anchor.kind === "block" &&
    local.anchor.blockId !== server.anchor.blockId
  ) {
    return false;
  }
  if (local.strokes.length < server.strokes.length) return false;
  return server.strokes.every((stroke, index) => {
    const mine = local.strokes[index];
    return (
      mine !== undefined &&
      mine.id === stroke.id &&
      mine.tool === stroke.tool &&
      mine.samples.length >= stroke.samples.length
    );
  });
}

/**
 * Explicit retry: rebases the records a stale acknowledgement left failed onto
 * the current server sequence, but only when that cannot destroy newer state
 * (same annotation, and the local snapshot extends the server's stroke list
 * prefix). A conflicting destructive operation stays failed and is reported.
 */
export async function retryInkSync(
  accountId: string,
  env: Partial<Env> = {},
): Promise<InkSyncResult> {
  if (!accountId) {
    return {
      submitted: 0,
      applied: 0,
      duplicates: 0,
      stale: 0,
      rejected: 0,
      failed: false,
    };
  }
  const resolved = defaultEnv(env);
  const records = listInkRecords(accountId, env);
  const failed = records.filter((record) => record.state === "failed");
  if (failed.length === 0) return syncInk(accountId, env);

  const groups = new Map<string, { documentId: string; revisionId: string }>();
  for (const record of failed) {
    groups.set(`${record.documentId}/${record.revisionId}`, {
      documentId: record.documentId,
      revisionId: record.revisionId,
    });
  }
  const server = new Map<string, InkAnnotation>();
  try {
    for (const group of groups.values()) {
      for (const annotation of await resolved.api.list(
        group.documentId,
        group.revisionId,
      )) {
        server.set(annotation.id, annotation);
      }
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Ink synchronization failed";
    for (const record of failed) {
      if (record.state !== "failed") continue;
      record.lastError = message;
    }
    writeInkRecords(accountId, records, env);
    return {
      submitted: 0,
      applied: 0,
      duplicates: 0,
      stale: 0,
      rejected: 0,
      failed: true,
    };
  }

  for (const record of failed) {
    record.blocked = false;
    const stored = server.get(record.annotationId);
    if (record.payload === null) {
      // Destructive: only rebaseable when nothing newer exists on the server.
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
    if (!isPrefixSuperset(record.payload, stored?.payload ?? null)) {
      record.permanent = true;
      record.lastError =
        "Newer ink exists on the server; this version was not retried.";
      continue;
    }
    record.seq = stored?.seq ?? 0;
    record.ackedJson = stored ? canonicalJson(stored.payload) : null;
    record.inflight = null;
    record.permanent = false;
    record.state = "local";
    record.lastError = null;
  }
  writeInkRecords(accountId, records, env);
  return syncInk(accountId, env);
}

/**
 * Restores the acknowledged annotations of one page from the server and merges
 * them into the outbox as already-synchronized records. Records with unsynced
 * local ink win, so a restore never overwrites work this client has not sent.
 * Only annotations of the exact same document, revision, layout and page are
 * ever considered: ink is never relocated across layout identities.
 */
export async function restorePageInk(
  accountId: string,
  scope: InkPageScope,
  env: Partial<Env> = {},
): Promise<NativeAnnotation[]> {
  if (!accountId) return [];
  const resolved = defaultEnv(env);
  const records = listInkRecords(accountId, env);
  let stored: InkAnnotation[];
  try {
    stored = await resolved.api.list(scope.documentId, scope.revisionId);
  } catch {
    return [];
  }
  const restored: NativeAnnotation[] = [];
  for (const annotation of stored) {
    if (
      annotation.layoutId !== scope.layoutId ||
      annotation.pageId !== scope.pageId
    ) {
      continue;
    }
    const existing = records.find(
      (record) =>
        record.annotationId === annotation.id && sameScope(record, scope),
    );
    if (existing && (isDirty(existing) || existing.inflight)) continue;
    if (annotation.deleted || !annotation.payload) {
      if (existing) {
        existing.payload = null;
        existing.deletedAtMs = existing.deletedAtMs ?? 0;
        existing.ackedDeleted = true;
        existing.ackedJson = null;
        existing.seq = annotation.seq;
        existing.state = "synced";
        existing.permanent = false;
        existing.lastError = null;
      }
      continue;
    }
    const json = canonicalJson(annotation.payload);
    if (existing) {
      existing.payload = annotation.payload;
      existing.anchor = annotation.payload.anchor;
      existing.seq = annotation.seq;
      existing.ackedJson = json;
      existing.ackedDeleted = false;
      existing.state = "synced";
      existing.inflight = null;
      existing.permanent = false;
      existing.lastError = null;
    } else {
      records.push({
        accountId,
        annotationId: annotation.id,
        ...scope,
        anchor: annotation.payload.anchor,
        seq: annotation.seq,
        payload: annotation.payload,
        deletedAtMs: null,
        source: "server",
        ackedJson: json,
        ackedDeleted: false,
        inflight: null,
        state: "synced",
        attempts: 0,
        blocked: false,
        lastError: null,
        permanent: false,
      });
    }
    restored.push({ id: annotation.id, payload: annotation.payload });
  }
  writeInkRecords(accountId, records, env);
  return restored;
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

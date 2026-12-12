import type { z } from "zod";
import {
  DEFAULT_SOUL_CONTENT,
  MAX_MEMORY_PAGE_SIZE,
  MEMORY_DOCUMENT_NAMES,
  memoryAgentUpdateInputSchema,
  memoryDocumentKindSchema,
  memoryDocumentSchema,
  memoryLearnerUpdateInputSchema,
  memoryMutationResultSchema,
  memoryRevisionPageSchema,
  memoryRevisionSchema,
  memorySnapshotSchema,
  type MemoryDocument,
  type MemoryDocumentKind,
  type MemoryMutationResult,
  type MemoryRevision,
  type MemoryRevisionOrigin,
  type MemoryRevisionPage,
  type MemorySnapshot,
} from "@lemma/contracts";
import {
  withPrincipal,
  type DbExecutor,
  type Principal,
} from "../db/principal.js";
import { ApiError, firstZodIssueMessage } from "../http/errors.js";
import { runMutation, runMutationTx } from "../graph/graph-service.js";
import { findRunStatus } from "../mastery/store.js";
import {
  decodeHistoryCursor,
  findLatestRevision,
  findLatestRevisions,
  findRevision,
  insertRevision,
  listRevisionPage,
  type MemoryRepo,
} from "./store.js";

/**
 * Business operations of the personal memory foundation. Every operation is
 * a typed, transport-free function over (repo, principal, kind, input), like
 * the graph and mastery services: the same functions serve the minimal
 * authenticated HTTP surface today and the future Pi integration without
 * duplicating domain logic. The owner identity always comes from the
 * trusted principal, never from request data.
 *
 * USER.md and SOUL.md are one append-only versioned document per
 * (owner, kind): the latest committed revision is the current document, and
 * a new account has no rows — USER.md is logically empty and SOUL.md
 * resolves to the bundled default, both at revision 0 (`isDefault`). Reads
 * never create rows.
 *
 * Mutation semantics (full-document replacement under optimistic
 * concurrency, exactly-once through the shared P2.0-A protocol):
 *  - every mutation requires `expectedRevision` and a stable
 *    `idempotencyKey`; a mismatch with the current revision is
 *    `409 STALE_REVISION` and nothing is persisted or claimed;
 *  - the same key with the same canonical input replays the recorded
 *    result (a replay never goes stale because newer revisions exist);
 *  - the same key with different content is `409 OPERATION_CONFLICT`;
 *  - an update whose content is byte-identical to the current committed
 *    document is a no-op returning the existing revision (`unchanged`),
 *    so a retried agent proposal never creates a duplicate revision;
 *  - the stored mutation result carries the revision identity and strictly
 *    necessary replay metadata only — never the Markdown body and never
 *    the rationale text (both are arbitrary personal content that lives
 *    only in the versioned table); the mutation response resolves the
 *    rationale from the immutable revision, on replay included.
 *
 * `updateLearnerProfileFromAgent` is the trusted internal boundary for
 * future agent-originated USER.md updates: USER.md only (never SOUL.md),
 * mandatory non-blank rationale, and a source run that must exist, belong
 * to the owner and have reached its successful terminal state. It has no
 * public HTTP route. This is a structural provenance check, not
 * authorization for a model to make arbitrary updates; the in-flight
 * fenced publication mechanism is P2.0-D.
 */

const DEFAULT_HISTORY_LIMIT = 25;

function parseKind(raw: string): MemoryDocumentKind {
  const parsed = memoryDocumentKindSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      "Document kind must be 'user' (USER.md) or 'soul' (SOUL.md).",
    );
  }
  return parsed.data;
}

function parseRevisionParam(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      "Revision must be a positive integer.",
    );
  }
  const revision = Number(raw);
  if (!Number.isInteger(revision) || revision < 1 || revision > 2_147_483_647) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      "Revision must be a positive integer.",
    );
  }
  return revision;
}

/**
 * Parses raw input against a shared contract schema at the transport-free
 * boundary and converts a schema failure into a controlled 400, so a caller
 * that bypasses the routes — a future owner-scoped agent tool — can never
 * turn invalid input into an internal error.
 */
function parseInput<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      firstZodIssueMessage(parsed.error.issues, "input"),
    );
  }
  return parsed.data;
}

/** The sparse revision-0 default of one document kind. */
function defaultDocument(kind: MemoryDocumentKind): MemoryDocument {
  return {
    kind,
    name: MEMORY_DOCUMENT_NAMES[kind],
    revision: 0,
    content: kind === "user" ? "" : DEFAULT_SOUL_CONTENT,
    origin: null,
    rationale: null,
    sourceRunId: null,
    createdAt: null,
    isDefault: true,
  };
}

function documentOf(
  row: MemoryRevision | null,
  kind: MemoryDocumentKind,
): MemoryDocument {
  if (row === null) return defaultDocument(kind);
  return {
    kind,
    name: MEMORY_DOCUMENT_NAMES[kind],
    revision: row.revision,
    content: row.content,
    origin: row.origin,
    rationale: row.rationale,
    sourceRunId: row.sourceRunId,
    createdAt: row.createdAt,
    isDefault: false,
  };
}

// ---------------------------------------------------------------------------
// Retrieval
// ---------------------------------------------------------------------------

/** The current USER.md or SOUL.md of the owner (sparse defaults included). */
export async function getPersonalMemoryDocument(
  repo: MemoryRepo,
  principal: Principal,
  kindRaw: string,
): Promise<MemoryDocument> {
  const kind = parseKind(kindRaw);
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const row = await findLatestRevision(tx, principal.id, kind);
      return memoryDocumentSchema.parse(documentOf(row, kind));
    },
    { accessMode: "read only" },
  );
}

/**
 * The bounded personal-context snapshot for the future Pi integration:
 * both documents read by one statement from one consistent PostgreSQL
 * snapshot, so a concurrent edit can never produce a mixed snapshot.
 */
export async function getPersonalMemorySnapshot(
  repo: MemoryRepo,
  principal: Principal,
): Promise<MemorySnapshot> {
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const latest = await findLatestRevisions(tx, principal.id);
      return memorySnapshotSchema.parse({
        user: documentOf(latest.user, "user"),
        soul: documentOf(latest.soul, "soul"),
      });
    },
    { accessMode: "read only" },
  );
}

/**
 * One bounded page of a document's revision history, newest first, metadata
 * only. The cursor is a server artifact over the monotonic revision and is
 * fully validated before any SQL runs.
 */
export async function listPersonalMemoryRevisions(
  repo: MemoryRepo,
  principal: Principal,
  kindRaw: string,
  query: { after?: string | null; limit?: number },
): Promise<MemoryRevisionPage> {
  const kind = parseKind(kindRaw);
  const limit = query.limit === undefined ? DEFAULT_HISTORY_LIMIT : query.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MEMORY_PAGE_SIZE) {
    throw new ApiError(
      400,
      "INVALID_REQUEST",
      `Limit must be an integer between 1 and ${MAX_MEMORY_PAGE_SIZE}.`,
    );
  }
  const after = query.after === undefined ? null : query.after;
  let cursor = null as ReturnType<typeof decodeHistoryCursor>;
  if (after !== null && after !== "") {
    cursor = decodeHistoryCursor(after);
    if (cursor === null) {
      throw new ApiError(
        400,
        "INVALID_REQUEST",
        "Pagination cursor is invalid.",
      );
    }
  }
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const page = await listRevisionPage(tx, principal.id, kind, {
        before: cursor,
        limit,
      });
      return memoryRevisionPageSchema.parse(page);
    },
    { accessMode: "read only" },
  );
}

/** One explicit historical revision with its full Markdown body. */
export async function getPersonalMemoryRevision(
  repo: MemoryRepo,
  principal: Principal,
  kindRaw: string,
  revisionRaw: string,
): Promise<MemoryRevision> {
  const kind = parseKind(kindRaw);
  const revision = parseRevisionParam(revisionRaw);
  return withPrincipal(
    repo.db,
    principal,
    async (tx) => {
      const row = await findRevision(tx, principal.id, kind, revision);
      if (!row) {
        throw new ApiError(404, "NOT_FOUND", "Revision not found.");
      }
      return memoryRevisionSchema.parse(row);
    },
    { accessMode: "read only" },
  );
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

interface UpdateInput {
  content: string;
  expectedRevision: number;
  rationale?: string | undefined;
}

/**
 * An optional rationale's contract-valid empty string becomes no rationale:
 * the migration accepts a NULL rationale but not a zero-length one, so the
 * empty string is normalized here, exactly like a declaration note in
 * P2.0-B — never rewritten beyond that.
 */
function optionalRationale(rationale: string | undefined): string | null {
  return rationale !== undefined && rationale.length > 0 ? rationale : null;
}

/**
 * Applies one full-document replacement inside the caller's transaction
 * (the shared runMutation lock order: account row FOR SHARE, owner-wide
 * advisory lock, claim-or-replay, then this apply, then settle — the
 * revision and the idempotency result commit atomically). The current
 * revision is resolved inside the lock, the expected revision is fenced
 * against it, the agent source run is validated against authoritative
 * storage, and an identical-content update is a no-op. The returned
 * result carries no Markdown body.
 */
async function applyMemoryUpdate(
  tx: DbExecutor,
  ownerId: string,
  kind: MemoryDocumentKind,
  input: UpdateInput,
  origin: MemoryRevisionOrigin,
  sourceRunId: string | null,
): Promise<Record<string, unknown>> {
  if (origin === "agent") {
    // Structural provenance: the cited run must exist, belong to this
    // owner (the query is owner-scoped and RLS re-checks it) and have
    // reached its successful terminal state. Missing/foreign: 404;
    // queued/running/failed/cancelled: 422. Nothing is persisted either way.
    const status = await findRunStatus(tx, ownerId, sourceRunId!);
    if (status === null) {
      throw new ApiError(404, "NOT_FOUND", "Source run not found.");
    }
    if (status !== "succeeded") {
      throw new ApiError(
        422,
        "SOURCE_RUN_NOT_SUCCEEDED",
        `The source run has not reached its successful terminal state (${status}).`,
      );
    }
  }

  const current = await findLatestRevision(tx, ownerId, kind);
  const currentRevision = current?.revision ?? 0;
  if (input.expectedRevision !== currentRevision) {
    throw new ApiError(
      409,
      "STALE_REVISION",
      `Expected revision ${input.expectedRevision} but ${MEMORY_DOCUMENT_NAMES[kind]} is at revision ${currentRevision}.`,
    );
  }

  // Identical-content no-op: exactly equal bytes against the current
  // committed document (no normalization — different line endings are a
  // different document). Only a persisted row can be "unchanged"; at
  // revision 0 every update is an explicit first save, even of empty
  // content, so a missing document stays distinguishable from a saved empty
  // one.
  if (current !== null && current.content === input.content) {
    // Settled result: revision identity + replay metadata only. The
    // rationale is resolved from the immutable revision by the caller,
    // never persisted into the idempotency log.
    return {
      kind,
      revision: current.revision,
      origin: current.origin,
      sourceRunId: current.sourceRunId,
      createdAt: current.createdAt,
      unchanged: true,
    };
  }

  const committed = await insertRevision(tx, {
    ownerId,
    kind,
    revision: currentRevision + 1,
    content: input.content,
    origin,
    rationale: optionalRationale(input.rationale),
    sourceRunId,
  });
  return {
    kind,
    revision: committed.revision,
    origin: committed.origin,
    sourceRunId: committed.sourceRunId,
    createdAt: committed.createdAt,
    unchanged: false,
  };
}

/**
 * Resolves the rationale of one committed revision from the versioned
 * table itself — the only place personal text is stored. Used to build the
 * mutation response (fresh apply and replay alike) without persisting
 * rationale text into the idempotency operation result.
 */
async function rationaleOfRevision(
  repo: MemoryRepo,
  principal: Principal,
  kind: MemoryDocumentKind,
  revision: number,
): Promise<string | null> {
  return withPrincipal(repo.db, principal, async (tx) => {
    const row = await findRevision(tx, principal.id, kind, revision);
    return row?.rationale ?? null;
  });
}

/**
 * The learner's explicit edit of USER.md or SOUL.md (the HTTP `PUT` reaches
 * this same operation). The server assigns `learner` origin; the caller
 * names the expected current revision and a stable idempotency key.
 */
export async function updatePersonalMemoryDocument(
  repo: MemoryRepo,
  principal: Principal,
  kindRaw: string,
  raw: unknown,
): Promise<MemoryMutationResult> {
  const kind = parseKind(kindRaw);
  const input = parseInput(memoryLearnerUpdateInputSchema(kind), raw);
  const result = await runMutation(
    repo,
    principal,
    "memory.update",
    { kind, ...input },
    input.idempotencyKey,
    (tx) => applyMemoryUpdate(tx, principal.id, kind, input, "learner", null),
  );
  const revision = Number(result["revision"]);
  return memoryMutationResultSchema.parse({
    ...result,
    rationale: await rationaleOfRevision(repo, principal, kind, revision),
    replayed: result["replayed"] === true,
  });
}

/**
 * The trusted internal agent update of USER.md (no public HTTP route).
 * Requires a stable idempotency key, the expected document revision, the
 * complete proposed Markdown, a non-blank rationale and an authoritative
 * source run id of a succeeded, owner-owned run. SOUL.md is not targetable:
 * the contract fixes `kind` to "user" and the migration CHECK enforces it a
 * second time. A stale proposal is `409 STALE_REVISION` and can never
 * overwrite a newer learner edit.
 */
export async function updateLearnerProfileFromAgent(
  repo: MemoryRepo,
  principal: Principal,
  raw: unknown,
): Promise<MemoryMutationResult> {
  const input = parseInput(memoryAgentUpdateInputSchema, raw);
  const result = await runMutation(
    repo,
    principal,
    "memory.agent-update",
    input,
    input.idempotencyKey,
    (tx) =>
      applyMemoryUpdate(tx, principal.id, "user", input, "agent", input.runId),
  );
  const revision = Number(result["revision"]);
  return memoryMutationResultSchema.parse({
    ...result,
    rationale: await rationaleOfRevision(repo, principal, "user", revision),
    replayed: result["replayed"] === true,
  });
}

/**
 * P2.0-D3: transaction-aware variant of the trusted agent USER.md update
 * for publication inside the worker's fenced success transaction. The
 * input must already be parsed; `idempotencyKey` and `runId` are
 * server-derived (the finalizing run, which this transaction has already
 * marked succeeded, so the authoritative source-run check passes inside
 * the same transaction). The result carries revision identity only — no
 * Markdown — exactly like the idempotency-log convention.
 */
export async function updateLearnerProfileFromAgentTx(
  tx: DbExecutor,
  principal: Principal,
  input: z.output<typeof memoryAgentUpdateInputSchema>,
): Promise<Record<string, unknown>> {
  return runMutationTx(
    tx,
    principal,
    "memory.agent-update",
    input,
    input.idempotencyKey,
    (tx2) =>
      applyMemoryUpdate(tx2, principal.id, "user", input, "agent", input.runId),
  );
}

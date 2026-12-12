import {
  DEFAULT_SOUL_CONTENT,
  MAX_SOUL_DOCUMENT_LENGTH,
  MAX_USER_DOCUMENT_LENGTH,
  PERSONAL_CONTEXT_BINDING_VERSION,
  PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION,
  PERSONAL_CONTEXT_MUTATION_BINDING_VERSION,
  graphCharLength,
  personalContextBindingSchema,
  type MemoryDocumentKind,
  type PersonalContextBinding,
  type PersonalContextDocumentRef,
} from "@lemma/contracts";
import type { DbExecutor, Principal } from "../db/principal.js";
import { withPrincipal } from "../db/principal.js";
import { ApiError } from "../http/errors.js";
import { instructionContractSha256, sha256Hex } from "../llm/instructions.js";
import { findLatestRevisions, findRevision, type MemoryRepo } from "./store.js";

/**
 * P2.0-D1 admitted-context binding: the immutable personal-memory revisions
 * a personalized run was admitted with.
 *
 * - `bindPersonalContextTx` runs INSIDE the run-admission transaction and
 *   reads both current documents with the P2.0-C one-statement snapshot, so
 *   the binding is always a coherent committed snapshot — never two
 *   independent reads, never the latest-at-execution-time.
 * - `resolvePersonalContext` resolves a persisted binding back to the exact
 *   authorized contents under the trusted owner principal (RLS re-checks
 *   ownership at the row level). It fails closed on missing, foreign,
 *   invalid or unsupported bindings and never falls back to current memory.
 *
 * Revision 0 is the row-less sparse default: USER.md is the empty document,
 * SOUL.md is the bundled application default, which may evolve across
 * releases. A revision-0 binding therefore records the SHA-256 of the exact
 * default content accepted at admission; resolution reconstructs that
 * default from the bundled registry below and fails closed when the hash no
 * longer identifies a supported default — the current default is never
 * silently substituted. A hash identifies content; it never reconstructs it.
 *
 * The binding and these functions carry revision identities and hashes only
 * — never Markdown — so run metadata, logs and error payloads stay free of
 * personal content.
 */

/** USER.md revision-0 default content: the logically empty document. */
export const USER_DEFAULT_CONTENT = "";

/**
 * The bundled SOUL.md defaults this build can reconstruct, newest first.
 * A revision-0 binding names one entry by content hash; when the default
 * evolves across releases, the previous entry stays listed here so an
 * accepted historical default still resolves exactly. When an accepted hash
 * is not listed, resolution fails closed instead of substituting the
 * current default.
 */
export const SOUL_DEFAULT_REGISTRY: ReadonlyArray<{
  version: number;
  content: string;
  sha256: string;
}> = [
  {
    version: 1,
    content: DEFAULT_SOUL_CONTENT,
    sha256: sha256Hex(DEFAULT_SOUL_CONTENT),
  },
];

/** The exact revision-0 default content for one kind, or null. */
function defaultContentOf(kind: MemoryDocumentKind): string {
  return kind === "user" ? USER_DEFAULT_CONTENT : DEFAULT_SOUL_CONTENT;
}

/** Resolves a revision-0 default by its accepted content hash, or null. */
function resolveDefaultContent(
  kind: MemoryDocumentKind,
  defaultSha256: string,
): string | null {
  if (kind === "user") {
    return defaultSha256 === sha256Hex(USER_DEFAULT_CONTENT)
      ? USER_DEFAULT_CONTENT
      : null;
  }
  const hit = SOUL_DEFAULT_REGISTRY.find(
    (entry) => entry.sha256 === defaultSha256,
  );
  return hit === undefined ? null : hit.content;
}

/** The content bound of one document kind, in code points. */
function contentMax(kind: MemoryDocumentKind): number {
  return kind === "user" ? MAX_USER_DOCUMENT_LENGTH : MAX_SOUL_DOCUMENT_LENGTH;
}

/**
 * Builds the binding for one admission inside the caller's transaction:
 * one `findLatestRevisions` statement gives both documents from one
 * consistent snapshot. Persisted revisions bind by revision identity;
 * revision 0 binds the current bundled default by content hash. The
 * binding also pins the application-instruction contract fingerprint
 * computed from the same task skill content the executor will use, so a
 * code or skill change between admission and first execution is detected
 * (and fails closed) instead of silently changing the run's instructions.
 */
export async function bindPersonalContextTx(
  tx: DbExecutor,
  ownerId: string,
  skill: string,
  workspaceReadSha256?: string,
  workspaceMutationSha256?: string,
): Promise<PersonalContextBinding> {
  const latest = await findLatestRevisions(tx, ownerId);
  const refOf = (
    kind: MemoryDocumentKind,
    revision: number | null,
  ): PersonalContextDocumentRef =>
    revision === null
      ? { revision: 0, defaultSha256: sha256Hex(defaultContentOf(kind)) }
      : { revision };
  return personalContextBindingSchema.parse({
    version:
      workspaceMutationSha256 !== undefined
        ? PERSONAL_CONTEXT_MUTATION_BINDING_VERSION
        : workspaceReadSha256 === undefined
          ? PERSONAL_CONTEXT_BINDING_VERSION
          : PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION,
    instructionsSha256: instructionContractSha256(skill),
    user: refOf("user", latest.user?.revision ?? null),
    soul: refOf("soul", latest.soul?.revision ?? null),
    ...(workspaceReadSha256 === undefined ? {} : { workspaceReadSha256 }),
    ...(workspaceMutationSha256 === undefined
      ? {}
      : { workspaceMutationSha256 }),
  });
}

/** The exact authorized contents a binding resolves to. */
export interface ResolvedPersonalContext {
  user: string;
  soul: string;
  binding: PersonalContextBinding;
}

/**
 * Resolves one admitted binding to the exact personal-memory contents under
 * the trusted owner principal. Fails closed (CONTEXT_UNRESOLVABLE) for an
 * invalid or unsupported binding, a missing or foreign revision, an
 * unreconstructable revision-0 default, or content over its bound — never
 * substitutes current memory, never truncates, never writes.
 */
export async function resolvePersonalContext(
  repo: MemoryRepo,
  principal: Principal,
  raw: unknown,
): Promise<ResolvedPersonalContext> {
  const parsed = personalContextBindingSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError(
      500,
      "CONTEXT_UNRESOLVABLE",
      "The admitted personal-context binding is invalid or unsupported.",
    );
  }
  const binding = parsed.data;
  return withPrincipal(repo.db, principal, async (tx) => {
    const resolveRef = async (
      kind: MemoryDocumentKind,
      ref: PersonalContextDocumentRef,
    ): Promise<string> => {
      if ("defaultSha256" in ref) {
        const content = resolveDefaultContent(kind, ref.defaultSha256);
        if (content === null) {
          throw new ApiError(
            500,
            "CONTEXT_UNRESOLVABLE",
            `The accepted revision-0 ${kind === "user" ? "USER.md" : "SOUL.md"} default can no longer be reconstructed.`,
          );
        }
        return content;
      }
      // Owner-scoped by the principal; FORCE RLS re-checks at the row level.
      const row = await findRevision(tx, principal.id, kind, ref.revision);
      if (row === null) {
        throw new ApiError(
          500,
          "CONTEXT_UNRESOLVABLE",
          `The accepted ${kind === "user" ? "USER.md" : "SOUL.md"} revision ${ref.revision} is not resolvable for this owner.`,
        );
      }
      // Reuse the memory bounds; never silently truncate accepted memory.
      if (graphCharLength(row.content) > contentMax(kind)) {
        throw new ApiError(
          500,
          "CONTEXT_UNRESOLVABLE",
          `The accepted ${kind === "user" ? "USER.md" : "SOUL.md"} revision exceeds its content bound.`,
        );
      }
      return row.content;
    };
    const [user, soul] = await Promise.all([
      resolveRef("user", binding.user),
      resolveRef("soul", binding.soul),
    ]);
    return { user, soul, binding };
  });
}

import { z } from "zod";

/**
 * P2.0-D1 admitted-context binding contracts.
 *
 * Every newly admitted personalized run (contextual ask, persistent
 * tutor turn, document generation) binds, inside the admission transaction,
 * the exact personal-memory revisions it was admitted with. The binding is
 * stored as an additive `personalContext` field of the internal persisted
 * run request (`app.agent_runs.request` jsonb): it is constructed server-side
 * from the trusted principal, never accepted from client input, carries no
 * Markdown and no credentials — only revision identities and, for the
 * row-less revision-0 defaults, a content hash of the application-bundled
 * default that was current at admission.
 *
 * The binding is immutable for the run's lifetime: retries, redeliveries and
 * crash recovery resolve these exact revisions, never the latest documents.
 * Idempotent replay of the same learner request returns the original run with
 * its original binding, so context freshness never turns a replay into a new
 * run. Diagnostic runs never carry a binding and never receive personal
 * memory.
 *
 * Revision semantics (P2.0-C): revisions start at 1 for persisted rows;
 * revision 0 is the sparse default with no row — USER.md revision 0 is the
 * empty document, SOUL.md revision 0 is the bundled default, which may evolve
 * across software releases. A hash alone does not reconstruct content, so a
 * revision-0 binding records the SHA-256 of the exact default content
 * accepted at admission; resolution fails closed when that default can no
 * longer be reconstructed from the bundled registry.
 */

/**
 * Version 2 adds `instructionsSha256`: the deterministic fingerprint of the
 * exact application-instruction contract. Version 3 additionally binds the
 * accepted workspace-read capability fingerprint; only v3 runs receive tools.
 * Version 4 additionally binds the accepted workspace-mutation capability
 * fingerprint (P2.0-D3); only v4 runs receive the mutation proposal tool, so
 * historical v3 read-only runs never silently acquire mutation capabilities.
 * A binding of an unknown version is present-but-invalid: it fails closed,
 * never treated as legacy.
 */
export const PERSONAL_CONTEXT_BINDING_VERSION = 2;
export const PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION = 3;
export const PERSONAL_CONTEXT_MUTATION_BINDING_VERSION = 4;

/** SHA-256 hex digest format used for revision-0 default identities. */
export const contextContentSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * One bound document revision: either a persisted revision (>= 1, resolved
 * through the immutable `app.personal_memory_revisions` row) or the sparse
 * revision-0 default identified by the content hash of the exact bundled
 * default accepted at admission.
 */
export const personalContextDocumentRefSchema = z.union([
  z.object({ revision: z.number().int().min(1).max(2_147_483_647) }).strict(),
  z
    .object({
      revision: z.literal(0),
      defaultSha256: contextContentSha256Schema,
    })
    .strict(),
]);
export type PersonalContextDocumentRef = z.infer<
  typeof personalContextDocumentRefSchema
>;

/**
 * The immutable admitted context binding of one personalized run: the
 * accepted USER.md and SOUL.md revision identities, the binding contract
 * version, and the SHA-256 fingerprint of the application-instruction
 * contract accepted at admission (invariant instructions + task skill
 * content + composition version — computed server-side from the same
 * authoritative sources used at execution). Version 3 additionally carries
 * the content-free workspace-read capability fingerprint. No Markdown,
 * assembled prompt, arguments, or credentials are stored in the binding.
 */
const personalContextBindingFields = {
  instructionsSha256: contextContentSha256Schema,
  user: personalContextDocumentRefSchema,
  soul: personalContextDocumentRefSchema,
};
export const personalContextBindingSchema = z.discriminatedUnion("version", [
  z.strictObject({
    ...personalContextBindingFields,
    version: z.literal(PERSONAL_CONTEXT_BINDING_VERSION),
  }),
  z.strictObject({
    ...personalContextBindingFields,
    version: z.literal(PERSONAL_CONTEXT_CAPABILITY_BINDING_VERSION),
    workspaceReadSha256: contextContentSha256Schema,
  }),
  z.strictObject({
    ...personalContextBindingFields,
    version: z.literal(PERSONAL_CONTEXT_MUTATION_BINDING_VERSION),
    workspaceReadSha256: contextContentSha256Schema,
    workspaceMutationSha256: contextContentSha256Schema,
  }),
]);
export type PersonalContextBinding = z.infer<
  typeof personalContextBindingSchema
>;

/**
 * Whether a persisted run request carries a `personalContext` own property
 * at all, independently of the property's value (own-property presence, not a
 * value check: an explicit `null` is present). Legacy pre-D1 run requests
 * have no such property and keep their non-personalized execution contract;
 * diagnostic runs never have one. A property that is present but invalid —
 * null, an empty object, a primitive, an unknown version — is NOT legacy:
 * callers must fail closed on it, never treat it as absent.
 */
export function hasPersonalContextField(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null) return false;
  return Object.prototype.hasOwnProperty.call(raw, "personalContext");
}

/**
 * Extracts the server-generated binding from a persisted run request. Returns
 * null both when the field is absent (legacy pre-D1 request) and when it is
 * present but invalid — callers distinguish the two with
 * `hasPersonalContextField`: absent means legacy, present-but-invalid means
 * fail closed. The field is internal: no public contract exposes it, and it is
 * never part of the learner-input idempotency fingerprint.
 */
export function personalContextOfRequest(
  raw: unknown,
): PersonalContextBinding | null {
  if (!hasPersonalContextField(raw)) return null;
  const value = (raw as Record<string, unknown>)["personalContext"];
  const parsed = personalContextBindingSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

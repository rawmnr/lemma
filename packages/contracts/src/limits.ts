/**
 * Shared limit constants for the LEMMA platform.
 *
 * These constants define the boundaries between learner-facing content
 * (pedagogical answers, questions) and internal system content (diagnostics,
 * reflections, document generation). Each limit is intentionally scoped to
 * its domain — do not blindly replace one limit with another.
 */

/**
 * Maximum length of a learner-facing answer text, enforced via Zod's
 * `.max()` which counts Unicode code points (not UTF-16 code units, not
 * bytes). For ASCII text these are equivalent; for emoji/surrogate pairs
 * the UTF-16 byte footprint can be up to 2× the code point count.
 *
 * Applies to answers shown to learners in:
 * - Tutor (learning) conversations
 * - Global (onboarding) conversations
 * - Contextual ask (margin tutoring) interactions
 *
 * Deliberately larger than the internal diagnostic/reflection bound (12_000)
 * because pedagogical answers may embed multiple SVG diagrams (each up to
 * 64 KiB source) alongside explanatory text.
 *
 * Does NOT apply to:
 * - Diagnostic run results (internal, 12_000)
 * - Reflection run results (internal, 12_000)
 * - Document generation (JSON schema-defined)
 * - User questions (4_000, see ask.ts)
 * - Personal memory entries (see personal-memory.ts)
 * - Agent tool read pages (see agent-read.ts, byte-bounded)
 */
export const MAX_LEARNER_ANSWER_LENGTH = 65_536;

/**
 * Maximum length (in UTF-16 code units) of an internal diagnostic or
 * reflection run result. These are system-internal outputs, not shown
 * directly to learners.
 */
export const MAX_INTERNAL_RUN_RESULT_LENGTH = 12_000;

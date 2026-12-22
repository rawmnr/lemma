# R7-A generation limits and answer integrity

## Root cause and effective limits

R6 reproduced learner generations ending at exactly 4096 output tokens: the Pi provider adapter applied a hard-coded `min(configured, 4096)` cap to every task, and a `finish_reason=length` response with non-empty text was treated as a successful answer. The first defect truncated learner output; the second allowed that partial output to be published. The LIVE qualification recorded 6/12 provider calls ending with `stopReason=length` at 4096 tokens; five were incorrectly persisted as succeeded. A deterministic provider/PostgreSQL regression reproduced both defects before correction.

Provider requests now use a task profile at the durable generation seam. The effective provider output limit is the minimum of the configured model `output_limit` (when set), the task ceiling, and the native catalog `maxTokens` when known. A configured value is never raised, including values below 16. For compatible models without native catalog data, the system does not infer additional model capacity. When the configured value is null, the worker uses the task-appropriate default instead of applying its internal diagnostic fallback to learner runs.

| Generation task | Ceiling |
| --- | ---: |
| Learner contextual Ask, conversation/Agent, and onboarding | 16,384 tokens |
| Diagnostic and reflection | 4,096 tokens |
| Conversation title | 512 tokens |
| Document generation | 4,096 tokens (historical behavior) |

The existing character boundary remains 65,536 Unicode code points. It is separate from provider token limits; exactly 65,536 code points are accepted and the next code point is rejected. The diagnostic output character ceiling also remains independently enforced.

## Durable output classification

Learner results are classified at the durable answer boundary before PostgreSQL publication:

- Provider `stopReason === "length"` is `OUTPUT_TRUNCATED`, regardless of whether text is present. No answer is committed.
- Exceeding the application character boundary is `OUTPUT_TOO_LARGE`.
- Empty or malformed output without exhaustion is `INVALID_OUTPUT`.

The application character abort carries a fixed internal sentinel through Pi Durable extraction so it can be distinguished from provider exhaustion. Arbitrary provider `errorMessage` content is not surfaced. Pi Durable's terminal-assistant behavior is unchanged, and no retry or regeneration is introduced.

Typed validation errors retain the available provider usage outcome. The worker passes that metadata to the existing fenced failure finalizer, which settles the failed run and writes its normal usage event in the same PostgreSQL transaction. The fence makes event publication idempotent under redelivery; token counts, cost, and duration are preserved when supplied by the provider/runtime.

## Recovery and compatibility

The worker's committed-answer list continues to include only successful runs. Its duplicate failed/cancelled-run queries now identify both statuses, and the durable conversation path uses the existing immutable native-context withdrawal mechanism to omit those uncommitted turns on later resumes. A failed partial answer is never included in a later learner transcript, while committed history is not rewritten. Previously committed answers whose provider stop reason was `length` remain readable; no historical data migration is performed.

## Deterministic evidence

The PostgreSQL-backed learner integration uses a deterministic HTTP provider to assert outbound `max_tokens`, status/error codes, answer visibility, usage persistence, and provider call counts. Cases cover completed output on both sides of 4096 tokens, non-empty and empty provider exhaustion, incomplete SVG, the exact and over-limit Unicode boundary (including astral characters), a lower configured limit, internal diagnostic limits, failed-turn replay/recovery and later continuation, and historical committed length-terminated output. Separate provider-wire tests preserve title, reflection, and document caps; the diagnostic integration continues to exercise its independent character limit.

These tests qualify the local implementation only; they are not a live-provider, deployed-instance, or device qualification claim.

# LEMMA

LEMMA is a personal learning workspace that preserves a learner's private evidence and activity across sessions.

## Language

**Learner**:
A person using LEMMA to pursue learning goals and build a private record of learning activity. _Avoid_: customer.

**Instance administrator**:
A person who configures and operates one self-hosted LEMMA instance and provisions learner accounts. Administrative access to instance infrastructure does not imply routine access to private learner content. _Avoid_: superuser (unless referring to a database role).

**Workspace**:
The private learning scope owned by one learner. In P1.0, each learner has one workspace and there is no sharing model. _Avoid_: tenant (implementation term).

**Provider connection**:
An administrator-configured connection to a model provider, including its endpoint and credential. _Avoid_: global provider (credentials are never global process state).

**Capability route**:
A configured choice of model for a particular kind of learning task. An unavailable or unverified capability is not operational merely because a provider claims support. _Avoid_: silent fallback.

**Agent run**:
A durable record of one bounded, authorized agent task, its lifecycle and its committed result. It is separate from any provider transcript or job-delivery attempt. _Avoid_: chat session.

**Annotation**:
One independently versioned ink unit for one page of one immutable document revision, identified by owner, document, revision, layout, page and a stable annotation id. It preserves the ordered stroke history (vector samples, pen or eraser tool, time and pressure when available) and its semantic anchor. Ink is never relocated onto another layout identity. _Avoid_: drawing, note.

**Annotation operation**:
One idempotent `put` or `delete` of a single annotation, carrying a client operation id and the server sequence the client last acknowledged. Repeats return the recorded acknowledgement; a stale sequence is refused. _Avoid_: patch, delta, event.

**Annotation outbox**:
The durable, account-scoped queue of not-yet-acknowledged annotation operations. It survives restarts and outages, is preserved across logout but never synchronized under another account, and never blocks ink capture. _Avoid_: cache, buffer.

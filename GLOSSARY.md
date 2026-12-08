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

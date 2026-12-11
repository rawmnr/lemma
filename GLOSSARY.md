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

**Domain**:
A learner's persistent intellectual workspace that organizes disciplines and holds concepts; the graph's domains form an append-only forest with multiple roots. Earlier drafts called it a topic; the contracts and schema use one abstraction. _Avoid_: topic, category.

**Concept**:
A reusable knowledge object in one learner's private graph, identified by a stable id shared across every domain that references it. _Avoid_: keyword, tag.

**Skill**:
An atomic assessable capability with a fixed depth (foundational, intermediate, advanced) and an observable success criterion. Only skills will carry mastery, and depth classifies the capability, never the learner's hold on it. _Avoid_: competency level, lesson.

**Prerequisite**:
A directed, advisory edge from one skill to the skill that depends on it. It never blocks admission, never propagates mastery and can never form a cycle. _Avoid_: dependency gate.

**Association**:
A symmetric, non-blocking link between two concepts, stored once in canonical order so direction cannot matter. _Avoid_: related-topic pointer.

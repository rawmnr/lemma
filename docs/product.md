# Product vision

## North star

Pick up an e-ink tablet, learn something worthwhile, write naturally with the pen, interact with an adaptive tutor, and resume with the same knowledge and context next time.

LEMMA is a personal learning workspace, not a generic chatbot, static ebook reader or course marketplace.

## Primary experience

- Open a topic or resume the next prepared activity.
- Read a concise, well-typeset personalized document containing prose, equations, diagrams and examples.
- Mark a passage or write a question in the margin without leaving the document.
- Receive a contextual explanation or choose to explore it Socratically.
- Practice using handwriting and receive feedback.
- Return later to a persistent record of demonstrated knowledge and misconceptions.

## Learning model

See [P2 Learning Core](p2-learning-core.md) for the detailed design. Domains and subdomains organize a personal, progressively mapped graph of concepts and atomic skills. Skills alone carry mastery: unknown, not acquired, partial or acquired, with distinct inferred, declared or demonstrated provenance. Skill depth (foundational, intermediate, advanced) is not mastery.

Learn toward an optional goal or Explore freely through reading, dialogue and practice. Reuse existing knowledge across domains and trust prior background unless there is a reason to revise it. One convincing autonomous demonstration can validate a skill; reading, agreement or credentials are not demonstrated evidence. Agent proposes changes; domain service validates them. Prerequisites never block exploration. No automatic decay or absolute mastery percentage.

## UX principles

- E-ink first: predictable pagination, crisp monochrome typography, deliberate partial/full refresh and minimal motion.
- Pen first: natural marking, writing and problem solving; explicit send rather than accidental model requests.
- Reading first: keep the original page stable while replies appear in margins or a separate view.
- Low friction: resume immediately; never require an elaborate prompt to begin.
- Agency: allow direct answers, Socratic questions, or independent reading; the learner controls the mode and pace.
- Offline reading and ink capture are target capabilities; network failures must not erase work.
- Make the experience rewarding through genuine progress and curiosity, not coercive streaks or inflated mastery.

## Initial scope

P0 proves the device interaction. P1 delivers the agentic reader. P2 introduces a topic-centered learning workspace and the three initial skills (document author, margin tutor, Socratic tutor).

Future opportunities include spaced review, cross-topic knowledge links, proactive readings, external-agent ingestion, exports and richer exercises. They are intentionally deferred.

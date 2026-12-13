# Pedagogical skills

P1.1-A implements the `document-author` skill for private lesson drafts; P1.2-A implements `margin-tutor` for contextual Ask on published lessons. P2.0-D4 implements `workspace-reflection` for deferred reflection. P2.0-E adds `conversational-onboarding` and `learning-companion` for global (not document-anchored) conversations. The later Socratic skill remains planned.

| Skill                     | Phase    | Responsibility                                                                                                                    |
| ------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| document-author           | P1.1-A   | Return validated semantic lesson content; the server assigns block IDs and controls publication.                                  |
| margin-tutor              | P1.2-A/B | Answer a learner's questions about one selected block across a persistent conversation, using only that block as document source. |
| workspace-reflection      | P2.0-D4  | Reflect over a bounded batch of committed interactions; stage one bounded workspace update.                                       |
| conversational-onboarding | P2.0-E   | Optional, interruptible onboarding conversation; progressively initialize USER.md and seed a first shallow domain map.            |
| learning-companion        | P2.0-E   | Free global learning conversation: progressive knowledge mapping, lazy prior-knowledge inference, correction guidance.            |
| socratic-tutor            | P2       | Diagnose and teach one question at a time; collect independent mastery evidence.                                                  |

The Socratic approach is inspired by the [Jane Street skill](https://github.com/janestreet/agent_skills/blob/main/socratic-tutor/SKILL.md). Review upstream licensing before copying any code or skill text. Keep skills portable and use explicit service tools rather than writing database state directly.

# Domain docs

LEMMA uses a single bounded context. Before exploring the codebase:

- Read `GLOSSARY.md` at the repository root for domain vocabulary.
- Read the decisions under `docs/adr/` that touch the area you are working in.

If either is missing, proceed silently. Do not create empty files or directories for setup. Use the `domain-modeling` skill to add the glossary when a term is settled or an ADR when an architectural decision warrants one.

Use the glossary's terms in issues, refactor proposals, hypotheses, and tests. If a necessary term is missing, reconsider whether it belongs in the domain or note the gap for `domain-modeling`.

If a proposal contradicts an ADR, name the ADR and explain why it is worth reopening rather than silently overriding it.

import type { BrowserContext } from "@playwright/test";
import type {
  GraphConcept,
  GraphDomain,
  GraphNeighborKind,
  GraphNeighborPage,
  GraphSearchCandidate,
  GraphSkill,
  MasteryCorrectionInput,
  MasteryMutationResult,
  MasteryObservation,
  MasteryProjection,
  MasteryState,
} from "@lemma/contracts";

export const STAMP = "2026-12-10T10:00:00.000Z";
export const ids = (kind: number, index: number) =>
  `6000000${kind}-0000-4000-8000-${String(index).padStart(12, "0")}`;
export const D = {
  literature: ids(1, 1),
  history: ids(1, 2),
  language: ids(1, 3),
  arts: ids(1, 4),
  physics: ids(1, 5),
  verse: ids(1, 6),
  rhetoric: ids(1, 7),
  other: ids(1, 8),
};
export const C = {
  kigo: ids(2, 1),
  space: ids(2, 2),
  optics: ids(2, 3),
  verbs: ids(2, 4),
};
export const S = {
  identify: ids(3, 1),
  compare: ids(3, 2),
  translate: ids(3, 3),
  compose: ids(3, 4),
  synthesize: ids(3, 5),
  refract: ids(3, 6),
};
export const FANOUT = 205;
export const EVIDENCE =
  "Named the season and pointed to the word that establishes it.";
export const LONG_SKILL = ids(3, 900);
export const LONG_CAPABILITY =
  "「衛星の軌道と光の屈折」と「近代日本文学の季語」を横断する長大な能力記述: explain how a pencil appears bent across the air–water boundary, compare season words across poems, and translate kigo without losing imagery. "
    .repeat(5)
    .slice(0, 499);
export const LONG_CONCEPT = ids(2, 950);
export const LONG_NAME =
  "衛星観測の記録と近代日本文学の季語を横断する長大な複合概念名、屈折と余白と季節の重なりを考える "
    .repeat(5)
    .slice(0, 199);
export const LONG_RATIONALE =
  "refraction と season word を横断する近接限界の観察記録、屈折率と季節語の重なりを考える "
    .repeat(40)
    .slice(0, 1999);
const fields = {
  createdAt: STAMP,
  updatedAt: STAMP,
  lifecycle: "active",
} as const;
const domain = (
  id: string,
  name: string,
  description: string,
  parentId: string | null = null,
): GraphDomain => ({ ...fields, id, name, description, parentId });
const concept = (
  id: string,
  name: string,
  definition: string,
  aliases: string[] = [],
): GraphConcept => ({ ...fields, id, name, definition, aliases });
const skill = (
  id: string,
  capability: string,
  criterion: string,
  depth: GraphSkill["depth"],
): GraphSkill => ({ ...fields, id, capability, criterion, depth });
const ordinal = (n: number) => String(n).padStart(3, "0");

const roots = [
  domain(
    D.literature,
    "近代日本文学",
    "Modern Japanese literature and the practice of close reading.",
  ),
  domain(
    D.history,
    "Ancient Rome",
    "Civic life, inscriptions, rhetoric and historical sources.",
  ),
  domain(
    D.language,
    "Linguistics & languages",
    "Grammar, translation and the structure of language.",
  ),
  domain(
    D.arts,
    "Music & visual arts",
    "Listening, composition and the role of negative space.",
  ),
  domain(D.physics, "Physics", "Light, waves and the material world."),
];
const mainConcepts = [
  concept(
    C.kigo,
    "季語",
    "A season word that places a poem in time without describing the weather.",
    ["season word", "きご"],
  ),
  concept(
    C.space,
    "余白",
    "The deliberate use of empty space in composition.",
    ["negative space", "間"],
  ),
  concept(
    C.optics,
    "Refraction",
    "A change in direction when light enters a different medium.",
  ),
  concept(
    C.verbs,
    "動詞の活用",
    "How Japanese verbs change to express tense, mood and politeness.",
  ),
];
const refraction = skill(
  S.refract,
  "Explain why a pencil looks bent in water",
  "Distinguish the path of light from the pencil’s shape using the air–water boundary.",
  "foundational",
);
const mainSkills = [
  skill(
    S.identify,
    "Identify a kigo in a haiku",
    "Point to the season word and explain how it establishes the season.",
    "foundational",
  ),
  skill(
    S.compare,
    "Compare season words across poems",
    "Explain one difference in how two poems allude to the same season.",
    "intermediate",
  ),
  skill(
    S.translate,
    "Translate a kigo into English",
    "Translate a season word without losing its imagery or seasonal reference.",
    "intermediate",
  ),
  skill(
    S.compose,
    "Compose a haiku around a kigo",
    "Write a haiku whose season word does more than name the weather.",
    "advanced",
  ),
  skill(
    S.synthesize,
    "Explain the relationship between 余白 and silence in a poem, a painting and a score",
    "Compare examples from each form and explain what the deliberate absence lets the reader, viewer or listener notice.",
    "advanced",
  ),
];

export function estimate(
  skillId: string,
  state: MasteryState = "unknown",
  provenance: MasteryProjection["provenance"] = null,
  revision = 0,
): MasteryProjection {
  return {
    skillId,
    state,
    provenance,
    revision,
    supportingObservationId: null,
    lastDemonstratedAt: null,
    updatedAt: revision ? STAMP : null,
  };
}

function demonstration(seq: number, nearLimit = false): MasteryObservation {
  return {
    id: ids(4, seq),
    skillId: S.identify,
    seq,
    provenance: "demonstrated",
    source: {
      kind: "tutor_question",
      runId: ids(5, seq),
      assessmentRunId: null,
    },
    outcome: "correct",
    autonomy: "independent",
    proposedEstimate: null,
    contraryTarget: null,
    rationale:
      seq === 1
        ? nearLimit
          ? LONG_RATIONALE
          : EVIDENCE
        : `Independent example ${ordinal(seq)}.`,
    policyVersion: "1",
    fromState: seq === 1 ? "unknown" : "acquired",
    fromProvenance: seq === 1 ? null : "demonstrated",
    toState: "acquired",
    toProvenance: "demonstrated",
    reason: seq === 1 ? "demonstration_established" : "demonstration_confirmed",
    createdAt: STAMP,
  };
}

export type Reply = { status: number; json: unknown };
export const ok = (json: unknown): Reply => ({ status: 200, json });
export const rejected = (status: number, error: string): Reply => ({
  status,
  json: { error },
});

function page<T>(
  items: readonly T[],
  key: (item: T) => string,
  after: string | null,
  limit: number,
) {
  const start =
    after === null ? 0 : items.findIndex((item) => key(item) === after) + 1;
  const rows = items.slice(start, start + limit);
  return {
    items: rows,
    nextAfter: start + limit < items.length ? key(rows.at(-1)!) : null,
  };
}

export async function installAtlasApi(
  context: BrowserContext,
  {
    size = FANOUT,
    evidence = 3,
    limit = 20,
    subdomains = 0,
    mapped = 0,
    longTitle = false,
    longName = false,
    longRationale = false,
    rootCount = 0,
  } = {},
) {
  const extraDomains = Array.from({ length: size }, (_, i) =>
    domain(
      ids(1, 100 + i),
      `Mapped context ${ordinal(i + 1)}`,
      "A direct context for inflection.",
    ),
  );
  const extraConcepts = Array.from({ length: size }, (_, i) =>
    concept(
      ids(2, 100 + i),
      `Lexicon note ${ordinal(i + 1)}`,
      "An example from the language notebook.",
    ),
  );
  const extraSkills = Array.from({ length: size }, (_, i) =>
    skill(
      ids(3, 100 + i),
      `Conjugate 動詞 ${ordinal(i + 1)}`,
      "Produce the inflected form and explain when it is used.",
      (["foundational", "intermediate", "advanced"] as const)[i % 3]!,
    ),
  );
  if (longTitle)
    extraSkills.push(
      skill(
        LONG_SKILL,
        LONG_CAPABILITY,
        "Produce the inflected form and explain when it is used.",
        "advanced",
      ),
    );
  const allDomains = [
    ...roots,
    domain(
      D.verse,
      "俳句と短歌",
      "Short verse, seasonal imagery and the compressed image.",
      D.literature,
    ),
    domain(ids(1, 9), "近代小説", "Modern Japanese fiction.", D.literature),
    domain(
      D.rhetoric,
      "Public life",
      "Speech and rhetoric in ancient Rome.",
      D.history,
    ),
    ...extraDomains,
  ];
  const extraChildren = Array.from({ length: subdomains }, (_, i) =>
    domain(
      ids(1, 500 + i),
      `Mapped branch ${ordinal(i + 1)}`,
      "A depth under the literature domain.",
      D.literature,
    ),
  );
  if (subdomains > 0) allDomains.push(...extraChildren);
  const other = domain(
    D.other,
    "Avery’s geometry notebook",
    "An independent learner’s domain.",
  );
  const allConcepts = [...mainConcepts, ...extraConcepts];
  const allSkills = [...mainSkills, refraction, ...extraSkills];
  const domainMembers: Record<string, GraphConcept[]> = {
    [D.verse]: [mainConcepts[0]!],
    [D.literature]: [mainConcepts[0]!, mainConcepts[1]!],
    [D.arts]: [mainConcepts[1]!],
    [D.physics]: [mainConcepts[2]!],
    [D.language]: [...extraConcepts, mainConcepts[3]!, mainConcepts[0]!],
  };
  for (const context of extraDomains)
    domainMembers[context.id] = [mainConcepts[3]!];
  const skillMembers: Record<string, GraphSkill[]> = {
    [C.kigo]: mainSkills,
    [C.space]: [mainSkills[2]!, mainSkills[4]!],
    [C.optics]: [refraction],
    [C.verbs]: extraSkills,
  };
  if (mapped > 0)
    domainMembers[D.literature] = [
      ...(domainMembers[D.literature] ?? []),
      ...extraConcepts.slice(0, mapped),
    ];
  if (longName)
    domainMembers[D.literature] = [
      ...(domainMembers[D.literature] ?? []),
      concept(
        LONG_CONCEPT,
        LONG_NAME,
        "A very long concept name inside a dense domain.",
      ),
    ];
  const associated: Record<string, GraphConcept[]> = {
    [C.kigo]: [mainConcepts[1]!, mainConcepts[2]!],
    [C.space]: [mainConcepts[0]!],
  };
  const prereq: Record<string, GraphSkill[]> = {
    [S.identify]: [mainSkills[1]!, mainSkills[2]!],
    [S.compose]: [mainSkills[0]!],
    [S.synthesize]: [mainSkills[0]!],
  };
  const reverseDomains = (id: string) =>
    Object.keys(domainMembers)
      .filter((d) => domainMembers[d]!.some((c) => c.id === id))
      .map((d) => allDomains.find((x) => x.id === d)!);
  const reverseConcepts = (id: string) =>
    allConcepts.filter((c) => skillMembers[c.id]?.some((s) => s.id === id));
  const dependents = (id: string) =>
    allSkills.filter((s) => prereq[s.id]?.some((p) => p.id === id));
  const skillRefs = (rows: GraphSkill[]) =>
    rows.map(({ id, capability, depth }) => ({
      skillId: id,
      capability,
      depth,
    }));
  const children = (id: string) => allDomains.filter((d) => d.parentId === id);
  const ledger = new Map<string, MasteryObservation[]>([
    [
      S.identify,
      Array.from({ length: evidence }, (_, i) =>
        demonstration(evidence - i, longRationale && evidence - i === 1),
      ),
    ],
  ]);
  const projections = new Map([
    [
      S.identify,
      {
        ...estimate(S.identify, "acquired", "demonstrated", evidence),
        supportingObservationId: ids(4, 1),
        lastDemonstratedAt: STAMP,
      },
    ],
    [S.compare, estimate(S.compare, "partial", "inferred", 1)],
    [S.translate, estimate(S.translate, "acquired", "declared", 1)],
    [S.compose, estimate(S.compose, "not_acquired", "declared", 1)],
    [S.refract, estimate(S.refract, "partial", "inferred", 1)],
  ]);
  const receipts = new Map<string, MasteryMutationResult>();
  const api = {
    roots: [...roots, ...extraDomains.slice(0, rootCount)],
    reads: [] as URL[],
    writes: [] as (MasteryCorrectionInput & { skillId: string })[],
    owner: "sam",
    revoked: false,
    projections,
    ledger,
    intercept: undefined as
      | ((
          url: URL,
          next: () => Reply,
          method: string,
        ) => Reply | Promise<Reply>)
      | undefined,
  };
  function respond(
    url: URL,
    method: string,
    body: MasteryCorrectionInput | undefined,
  ): Reply {
    const path = url.pathname;
    if (path === "/api/me")
      return api.revoked
        ? rejected(401, "UNAUTHENTICATED")
        : ok({
            id: api.owner,
            name: api.owner === "sam" ? "Sam" : "Avery",
            email: `${api.owner}@lemma.test`,
            role: "learner",
          });
    if (path === "/api/auth/sign-out") {
      api.revoked = true;
      return ok({ success: true });
    }
    if (api.revoked) return rejected(401, "UNAUTHENTICATED");
    if (path === "/api/runs") return ok([]);
    if (api.owner !== "sam")
      return path === "/api/graph/domains"
        ? ok({ domains: [other], nextAfter: null })
        : rejected(404, "NOT_FOUND");
    const after = url.searchParams.get("after");
    const cap = Math.min(limit, Number(url.searchParams.get("limit") ?? 20));
    if (path === "/api/graph/domains") {
      const p = page(api.roots, (d) => d.id, after, cap);
      return ok({ domains: p.items, nextAfter: p.nextAfter });
    }
    if (path === "/api/graph/membership") {
      const q = url.searchParams;
      const kind = q.get("kind");
      const d = q.get("domainId") ?? "",
        c = q.get("conceptId") ?? "";
      const exists =
        kind === "domain_parent"
          ? allDomains.find((x) => x.id === d)?.parentId === q.get("parentId")
          : kind === "domain_concept"
            ? domainMembers[d]?.some((x) => x.id === c)
            : skillMembers[c]?.some((x) => x.id === q.get("skillId"));
      if (
        (kind === "domain_concept" && !allDomains.some((x) => x.id === d)) ||
        (kind === "concept_skill" && !allConcepts.some((x) => x.id === c))
      )
        return rejected(404, "NOT_FOUND");
      return ok({ kind, exists: Boolean(exists) });
    }
    if (path === "/api/graph/search") {
      const q = url.searchParams.get("q")!.toLowerCase();
      const kind = url.searchParams.get("kind");
      const candidates: { id: string; item: GraphSearchCandidate }[] =
        kind === "domain"
          ? allDomains
              .filter((d) =>
                `${d.name} ${d.description}`.toLowerCase().includes(q),
              )
              .map((domain) => ({
                id: domain.id,
                item: { kind, domain, match: "contains" },
              }))
          : kind === "concept"
            ? allConcepts
                .filter((c) =>
                  `${c.name} ${c.definition} ${c.aliases.join(" ")}`
                    .toLowerCase()
                    .includes(q),
                )
                .map((concept) => ({
                  id: concept.id,
                  item: { kind, concept, match: "contains" },
                }))
            : allSkills
                .filter((s) =>
                  `${s.capability} ${s.criterion}`.toLowerCase().includes(q),
                )
                .map((skill) => ({
                  id: skill.id,
                  item: { kind: "skill", skill, match: "contains" },
                }));
      const p = page(candidates, (r) => r.id, after, cap);
      return ok({
        candidates: p.items.map((row) => row.item),
        nextAfter: p.nextAfter,
      });
    }
    const [, , surface, collection, id, tail] = path.split("/");
    if (surface === "graph" && collection === "neighbors" && id && tail) {
      const rows = {
        domain_children: children(tail),
        domain_concepts: domainMembers[tail] ?? [],
        concept_domains: reverseDomains(tail),
        concept_skills: skillMembers[tail] ?? [],
        concept_associations: (associated[tail] ?? []).map((c) => ({
          conceptId: c.id,
          name: c.name,
        })),
        skill_concepts: reverseConcepts(tail),
        skill_prerequisites: skillRefs(prereq[tail] ?? []),
        skill_dependents: skillRefs(dependents(tail)),
      }[id as GraphNeighborKind];
      if (rows)
        return ok({
          kind: id,
          ...page<GraphNeighborPage["items"][number]>(
            rows,
            (r) =>
              "id" in r ? r.id : "conceptId" in r ? r.conceptId : r.skillId,
            after,
            cap,
          ),
        });
    }
    if (surface === "graph" && id) {
      if (collection === "domains") {
        const d = allDomains.find((x) => x.id === id);
        if (d)
          return ok({
            domain: d,
            parent: allDomains.find((x) => x.id === d.parentId) ?? null,
            children: children(id).slice(0, 200),
            childrenTruncated: children(id).length > 200,
            concepts: (domainMembers[id] ?? []).slice(0, 200),
            conceptsTruncated: (domainMembers[id]?.length ?? 0) > 200,
          });
      }
      if (collection === "concepts") {
        const c = allConcepts.find((x) => x.id === id);
        const memberships = reverseDomains(id).sort((a, b) =>
          a.id.localeCompare(b.id),
        );
        if (c)
          return ok({
            concept: c,
            domains: memberships.slice(0, 200),
            domainsTruncated: memberships.length > 200,
            skills: (skillMembers[id] ?? []).slice(0, 200),
            skillsTruncated: (skillMembers[id]?.length ?? 0) > 200,
            associations: (associated[id] ?? []).map((x) => ({
              conceptId: x.id,
              name: x.name,
            })),
            associationsTruncated: false,
          });
      }
      if (collection === "skills") {
        const s = allSkills.find((x) => x.id === id);
        if (s)
          return ok({
            skill: s,
            concepts: reverseConcepts(id),
            conceptsTruncated: false,
            prerequisites: skillRefs(prereq[id] ?? []),
            prerequisitesTruncated: false,
            dependents: skillRefs(dependents(id)),
            dependentsTruncated: false,
          });
      }
    }
    if (path === "/api/mastery/skills")
      return ok({
        entries: (url.searchParams.get("ids") ?? "")
          .split(",")
          .filter((id) => allSkills.some((s) => s.id === id))
          .map((id) => ({ mastery: projections.get(id) ?? estimate(id) })),
      });
    if (surface === "mastery" && id) {
      const current = projections.get(id) ?? estimate(id);
      if (!tail && method === "GET") return ok(current);
      if (tail === "observations") {
        const p = page(ledger.get(id) ?? [], (o) => String(o.seq), after, cap);
        return ok({ observations: p.items, nextAfter: p.nextAfter });
      }
      if (tail === "corrections" && body) {
        const key = body.idempotencyKey!;
        const receipt = receipts.get(key);
        if (receipt) return ok({ ...receipt, replayed: true });
        if (body.expectedRevision !== current.revision)
          return rejected(409, "STALE_REVISION");
        const revision = current.revision + 1;
        const changed = current.state !== body.estimate;
        const provenance = changed
          ? body.estimate === "unknown"
            ? null
            : "declared"
          : current.provenance;
        const observation: MasteryObservation = {
          ...demonstration(revision),
          id: ids(4, 1000 + revision),
          skillId: id,
          provenance: "declared",
          outcome: null,
          autonomy: null,
          source: {
            kind: "learner_declaration",
            runId: null,
            assessmentRunId: null,
          },
          proposedEstimate: body.estimate,
          rationale: body.note ?? null,
          fromState: current.state,
          fromProvenance: current.provenance,
          toState: body.estimate,
          toProvenance: provenance,
          reason: !changed
            ? "declaration_confirmed"
            : provenance === null
              ? "declaration_withdrew_estimate"
              : "declaration_revised",
        };
        const mastery = {
          ...current,
          revision,
          state: body.estimate,
          provenance,
          supportingObservationId: changed
            ? observation.id
            : current.supportingObservationId,
        };
        ledger.set(id, [observation, ...(ledger.get(id) ?? [])]);
        projections.set(id, mastery);
        const result = { mastery, observation, replayed: false };
        receipts.set(key, result);
        return ok(result);
      }
    }
    return rejected(404, "NOT_FOUND");
  }
  await context.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const correction =
      method === "POST" && url.pathname.endsWith("/corrections")
        ? (request.postDataJSON() as MasteryCorrectionInput)
        : undefined;
    if (method === "GET") api.reads.push(url);
    if (correction)
      api.writes.push({ ...correction, skillId: url.pathname.split("/")[4]! });
    const next = () => respond(url, method, correction);
    await route.fulfill(await (api.intercept?.(url, next, method) ?? next()));
  });
  return api;
}

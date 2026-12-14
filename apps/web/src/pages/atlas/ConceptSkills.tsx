import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { GraphSkill, MasteryProjection } from "@lemma/contracts";
import { masteryApi } from "../../api";
import { useAuth } from "../../auth";
import { ATLAS_PAGE_SIZE, useAtlasScope, useNeighbors } from "./data";
import {
  atlasLink,
  AtlasRow,
  CollectionStatus,
  CollectionTitle,
  DEPTHS,
  MasteryMark,
} from "./ui";

// A projection is never inferred from an omitted or failed batch member. The
// server explicitly synthesizes unknown/null for an owned, unobserved skill.
type Estimate = MasteryProjection | "loading" | "unavailable";

function VisibleSkills({
  skills,
  concept,
  domain,
}: {
  skills: GraphSkill[];
  concept: string;
  domain: string | undefined;
}) {
  const scope = useAtlasScope();
  const { verifyingIdentity } = useAuth();
  const flights = useRef(new Map<string, symbol>());
  const [estimates, setEstimates] = useState(new Map<string, Estimate>());
  useLayoutEffect(() => () => flights.current.clear(), []);

  function load(ids: string[]) {
    if (!scope.canStart()) return;
    const pending = ids.filter((id) => !flights.current.has(id));
    if (!pending.length) return;
    const token = Symbol();
    for (const id of pending) flights.current.set(id, token);
    setEstimates((old) => {
      const next = new Map(old);
      for (const id of pending) next.set(id, "loading");
      return next;
    });
    function apply(batch: string[], projections: Map<string, Estimate>) {
      if (
        !scope.isLive() ||
        !batch.every((id) => flights.current.get(id) === token)
      )
        return;
      for (const id of batch) flights.current.delete(id);
      setEstimates((old) => {
        const next = new Map(old);
        for (const id of batch)
          next.set(id, projections.get(id) ?? "unavailable");
        return next;
      });
    }
    for (let i = 0; i < pending.length; i += ATLAS_PAGE_SIZE) {
      const batch = pending.slice(i, i + ATLAS_PAGE_SIZE);
      void masteryApi.batch(batch).then(
        ({ entries }) => {
          const projections = new Map<string, Estimate>();
          for (const { mastery } of entries) {
            projections.set(
              mastery.skillId,
              projections.has(mastery.skillId) ? "unavailable" : mastery,
            );
          }
          apply(batch, projections);
        },
        (error: unknown) => {
          if (
            scope.isLive() &&
            batch.every((id) => flights.current.get(id) === token)
          )
            scope.onError(error);
          apply(batch, new Map());
        },
      );
    }
  }
  const loadNew = useEffectEvent(() =>
    load(skills.filter(({ id }) => !estimates.has(id)).map(({ id }) => id)),
  );
  useEffect(() => {
    if (!verifyingIdentity) loadNew();
  }, [skills, verifyingIdentity]);

  const groups: Record<GraphSkill["depth"], GraphSkill[]> = {
    foundational: [],
    intermediate: [],
    advanced: [],
  };
  for (const skill of skills) groups[skill.depth].push(skill);
  const unavailable = skills.filter(
    ({ id }) => estimates.get(id) === "unavailable",
  );
  return (
    <>
      {Object.entries(groups).map(
        ([depth, items]) =>
          items.length > 0 && (
            <div className="atlas-depth" key={depth}>
              <h3>{DEPTHS[depth as GraphSkill["depth"]]}</h3>
              <ul className="list">
                {items.map(({ id, capability }) => {
                  const mastery = estimates.get(id);
                  return (
                    <AtlasRow
                      href={atlasLink("skills", id, { concept, domain })}
                      title={capability}
                      key={id}
                    >
                      {typeof mastery === "object" ? (
                        <span data-testid="mastery-state">
                          <MasteryMark
                            state={mastery.state}
                            provenance={mastery.provenance}
                          />
                        </span>
                      ) : mastery === "unavailable" ? (
                        "Mastery unavailable"
                      ) : (
                        "Loading mastery…"
                      )}
                    </AtlasRow>
                  );
                })}
              </ul>
            </div>
          ),
      )}
      {unavailable.length > 0 && (
        <div className="notice" role="status">
          <p>
            Some mastery estimates are unavailable. Skill links are still
            available.
          </p>
          <button
            type="button"
            className="secondary"
            disabled={verifyingIdentity}
            onClick={() => load(unavailable.map(({ id }) => id))}
          >
            Retry mastery
          </button>
        </div>
      )}
    </>
  );
}

export function ConceptSkills({
  id,
  domain,
}: {
  id: string;
  domain: string | undefined;
}) {
  const page = useNeighbors(id, "concept_skills", (skill) => skill.id);
  return (
    <section
      className="editorial-section"
      aria-labelledby="atlas-skills-heading"
    >
      <CollectionTitle
        id="atlas-skills-heading"
        title="Skills"
        label="skills"
        page={page}
      />
      {page.items && page.items.length > 0 && (
        <VisibleSkills
          key={page.generation}
          skills={page.items}
          concept={id}
          domain={domain}
        />
      )}
      <CollectionStatus
        page={page}
        label="skills"
        empty="No skills are linked to this concept yet."
      />
    </section>
  );
}

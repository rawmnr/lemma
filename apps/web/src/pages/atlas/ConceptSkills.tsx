import {
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { GraphSkill, MasteryProjection } from "@lemma/contracts";
import { masteryApi } from "../../api";
import { useAuth } from "../../auth";
import {
  ATLAS_PAGE_SIZE,
  AtlasRefresh,
  useAtlasScope,
  useNeighbors,
} from "./data";
import {
  atlasLink,
  AtlasRow,
  CollectionStatus,
  CollectionTitle,
  DEPTHS,
  MasteryCircle,
  MasteryMark,
  SectionReturn,
} from "./ui";

// A projection is never inferred from an omitted or failed batch member. The
// server explicitly synthesizes unknown/null for an owned, unobserved skill.
type Estimate = MasteryProjection | "loading" | "unavailable";

function VisibleSkills({
  skills,
  concept,
  domain,
  limited,
}: {
  skills: GraphSkill[];
  concept: string;
  domain: string | undefined;
  limited: boolean;
}) {
  const scope = useAtlasScope();
  const { identityConfirmed, verifyingIdentity } = useAuth();
  const refreshCtx = useContext(AtlasRefresh);
  const flights = useRef(new Map<string, symbol>());
  const initialFlight = useRef<(() => void) | null>(null);
  const initialTracked = useRef(false);
  const [estimates, setEstimates] = useState(new Map<string, Estimate>());
  const [initiallyOpen] = useState(!limited);
  useLayoutEffect(
    () => () => {
      flights.current.clear();
      initialFlight.current?.();
      initialFlight.current = null;
    },
    [],
  );

  function load(ids: string[], trackInitial = false) {
    if (!scope.canStart()) return;
    const pending = ids.filter((id) => !flights.current.has(id));
    if (!pending.length) return;
    const token = Symbol();
    if (trackInitial && !initialTracked.current) {
      initialTracked.current = true;
      initialFlight.current = refreshCtx?.track?.() ?? null;
    }
    for (const id of pending) flights.current.set(id, token);
    setEstimates((old) => {
      const next = new Map(old);
      for (const id of pending) next.set(id, "loading");
      return next;
    });
    function apply(batch: string[], projections: Map<string, Estimate>) {
      const current = batch.every((id) => flights.current.get(id) === token);
      const live = scope.isLive();
      if (trackInitial && current) {
        initialFlight.current?.();
        initialFlight.current = null;
        if (!live) initialTracked.current = false;
      }
      if (!live || !current) {
        if (current) {
          for (const id of batch) flights.current.delete(id);
        }
        return;
      }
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
    load(
      skills.filter(({ id }) => !estimates.has(id)).map(({ id }) => id),
      !initialTracked.current,
    ),
  );
  useEffect(() => {
    if (identityConfirmed && !verifyingIdentity) loadNew();
  }, [skills, identityConfirmed, verifyingIdentity]);

  const groups: Record<GraphSkill["depth"], GraphSkill[]> = {
    foundational: [],
    intermediate: [],
    advanced: [],
  };
  const unavailable: string[] = [];
  for (const skill of skills) {
    groups[skill.depth].push(skill);
    if (estimates.get(skill.id) === "unavailable") unavailable.push(skill.id);
  }
  return (
    <>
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
            onClick={() => load(unavailable)}
          >
            Retry mastery
          </button>
        </div>
      )}
      {(Object.keys(groups) as GraphSkill["depth"][]).map((depth) => {
        const items = groups[depth];
        if (!items.length) return null;
        return (
          <details className="atlas-depth" key={depth} open={initiallyOpen}>
            <summary>{DEPTHS[depth]}</summary>
            <ul className="list">
              {items.map(({ id, capability }) => {
                const mastery = estimates.get(id);
                return (
                  <AtlasRow
                    href={atlasLink("skills", id, { concept, domain })}
                    title={capability}
                    key={id}
                    marker={
                      typeof mastery === "object" ? (
                        <MasteryCircle state={mastery.state} />
                      ) : (
                        <span
                          aria-hidden="true"
                          className="atlas-mastery-circle"
                        />
                      )
                    }
                  >
                    {typeof mastery === "object" ? (
                      <span data-testid="mastery-state">
                        <MasteryMark
                          state={mastery.state}
                          provenance={mastery.provenance}
                          leading={false}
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
          </details>
        );
      })}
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
          limited={page.nextAfter !== null}
        />
      )}
      <CollectionStatus
        page={page}
        label="skills"
        empty="No skills are linked to this concept yet."
      />
      {(page.items?.length ?? 0) > 10 && <SectionReturn />}
    </section>
  );
}

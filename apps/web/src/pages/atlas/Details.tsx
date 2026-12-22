import type { ReactNode } from "react";
import type { GraphDomain, GraphNeighborKind } from "@lemma/contracts";
import { graphApi } from "../../api";
import type { AtlasContext, CanonicalRoute } from "../../router";
import { useBreadcrumbs } from "./breadcrumbs";
import {
  AtlasConversationActions,
  type AtlasConversationTarget,
} from "./ConversationActions";
import { ConceptSkills } from "./ConceptSkills";
import { type AtlasNeighbor, useAtlasRead, useNeighbors } from "./data";
import { EntityConversations } from "./EntityConversations";
import {
  atlasLink,
  AtlasIntro,
  AtlasRow,
  Breadcrumbs,
  CollectionStatus,
  CollectionTitle,
  DEPTHS,
  focusAtlasHeading,
  ReadStatus,
  SectionReturn,
} from "./ui";
import { SkillMastery } from "./SkillMastery";

function Relation<K extends GraphNeighborKind>({
  id,
  kind,
  title,
  empty,
  label,
  keyOf,
  row,
  children,
}: {
  id: string;
  kind: K;
  title: string;
  empty: string;
  label: string;
  keyOf: (item: AtlasNeighbor<K>) => string;
  row: (item: AtlasNeighbor<K>) => ReactNode;
  children?: ReactNode;
}) {
  const page = useNeighbors(id, kind, keyOf);
  return (
    <section className="editorial-section" aria-labelledby={kind}>
      <CollectionTitle id={kind} title={title} label={label} page={page} />
      {children}
      {page.items && page.items.length > 0 && (
        <ul className="list">{page.items.map(row)}</ul>
      )}
      <CollectionStatus page={page} label={label} empty={empty} />
      {(page.items?.length ?? 0) > 10 && <SectionReturn />}
    </section>
  );
}

const SECTIONS = {
  domains: [
    ["domain_concepts", "Concepts"],
    ["domain_children", "Subdomains"],
    ["atlas-conversations-heading", "Conversations"],
  ],
  concepts: [
    ["atlas-skills-heading", "Skills"],
    ["concept_domains", "Domains"],
    ["concept_associations", "Associated concepts"],
    ["atlas-conversations-heading", "Conversations"],
  ],
  skills: [
    ["atlas-estimate-heading", "Current estimate"],
    ["atlas-evidence-heading", "Evidence history"],
    ["skill_concepts", "Related concepts"],
    ["skill_prerequisites", "Prerequisites"],
    ["skill_dependents", "Dependent skills"],
    ["atlas-conversations-heading", "Conversations"],
  ],
} as const;

function ContextualDetail({
  route,
  title,
  kind,
  parent,
  intro,
  readStatus,
  children,
}: {
  route: CanonicalRoute;
  title: string;
  kind: string;
  parent?: GraphDomain | null;
  intro?: ReactNode;
  readStatus: ReactNode;
  children: (context: AtlasContext) => ReactNode;
}) {
  const crumbs = useBreadcrumbs(route, parent);
  const sections = SECTIONS[route.section];
  let target: AtlasConversationTarget;
  if (route.section === "domains")
    target = { kind: "domain", label: title, id: route.id };
  else if (route.section === "concepts")
    target = { kind: "concept", label: title, id: route.id };
  else target = { kind: "skill", label: title, id: route.id };
  return (
    <>
      <Breadcrumbs
        trail={crumbs.value?.trail ?? []}
        current={route.section === "skills" ? "Skill" : title}
      />
      <AtlasIntro kind={kind} title={title}>
        {intro}
        <AtlasConversationActions target={target} />
      </AtlasIntro>
      {readStatus}
      {(route.context.domain || route.context.concept) && (
        <ReadStatus read={crumbs} label="breadcrumb context" />
      )}
      <nav
        className="atlas-section-links"
        aria-label="On this page"
        id="atlas-sections"
        tabIndex={-1}
      >
        {sections.map(([id, label]) => (
          <button
            type="button"
            className="atlas-text-action"
            key={id}
            onClick={() => focusAtlasHeading(id)}
          >
            {label}
          </button>
        ))}
      </nav>
      {children(crumbs.value?.context ?? {})}
    </>
  );
}

export function AtlasDetails({ route }: { route: CanonicalRoute }) {
  const id = route.id.toLowerCase();
  const section = route.section;
  const kind = { domains: "Domain", concepts: "Concept", skills: "Skill" }[
    section
  ];
  const read = useAtlasRead(
    async () => {
      switch (section) {
        case "domains": {
          const detail = await graphApi.getDomain(id);
          if (detail.domain.id !== id)
            throw new Error("Unexpected domain response");
          return { section, detail } as const;
        }
        case "concepts": {
          const detail = await graphApi.getConcept(id);
          if (detail.concept.id !== id)
            throw new Error("Unexpected concept response");
          return { section, detail } as const;
        }
        case "skills": {
          const detail = await graphApi.getSkill(id);
          if (detail.skill.id !== id)
            throw new Error("Unexpected skill response");
          return { section, detail } as const;
        }
      }
    },
    true,
    `atlas:entity:${section}:${id}`,
  );
  const canonical = { ...route, id };
  const record = read.value;
  const readStatus = <ReadStatus read={read} label={kind.toLowerCase()} />;
  if (!record)
    return (
      <>
        <Breadcrumbs trail={[]} current={kind} />
        <AtlasIntro kind="Personal knowledge" title={kind} />
        {readStatus}
      </>
    );

  if (record.section === "domains") {
    const { domain, parent } = record.detail;
    return (
      <ContextualDetail
        route={canonical}
        title={domain.name}
        kind={kind}
        readStatus={readStatus}
        parent={parent}
        intro={
          domain.description && <p className="lede">{domain.description}</p>
        }
      >
        {() => (
          <>
            <Relation
              id={id}
              kind="domain_concepts"
              title="Concepts"
              label="concepts"
              empty="No concepts are mapped directly to this domain yet."
              keyOf={(item) => item.id}
              row={(item) => (
                <AtlasRow
                  key={item.id}
                  title={item.name}
                  href={atlasLink("concepts", item.id, { domain: id })}
                >
                  {item.definition}
                </AtlasRow>
              )}
            />
            <Relation
              id={id}
              kind="domain_children"
              title="Subdomains"
              label="subdomains"
              empty="No subdomains yet."
              keyOf={(item) => item.id}
              row={(item) => (
                <AtlasRow
                  key={item.id}
                  title={item.name}
                  href={atlasLink("domains", item.id, { domain: id })}
                >
                  {item.description}
                </AtlasRow>
              )}
            />
            <EntityConversations id={id} kind="domain" />
          </>
        )}
      </ContextualDetail>
    );
  }
  if (record.section === "concepts") {
    const { concept } = record.detail;
    return (
      <ContextualDetail
        route={canonical}
        title={concept.name}
        kind={kind}
        readStatus={readStatus}
        intro={
          <>
            <p className="lede">{concept.definition}</p>
            {concept.aliases.length > 0 && (
              <p className="atlas-aliases">
                Also known as {concept.aliases.join(" · ")}
              </p>
            )}
          </>
        }
      >
        {({ domain }) => (
          <>
            <ConceptSkills id={id} domain={domain} />
            <Relation
              id={id}
              kind="concept_domains"
              title="Domains"
              label="domains"
              empty="This concept has no direct domain memberships yet."
              keyOf={(item) => item.id}
              row={(item) => (
                <AtlasRow
                  key={item.id}
                  title={item.name}
                  href={atlasLink("domains", item.id)}
                >
                  Direct membership
                </AtlasRow>
              )}
            />
            <Relation
              id={id}
              kind="concept_associations"
              title="Associated concepts"
              label="associations"
              empty="No direct associations yet."
              keyOf={(item) => item.conceptId}
              row={(item) => (
                <AtlasRow
                  key={item.conceptId}
                  title={item.name}
                  href={atlasLink("concepts", item.conceptId)}
                >
                  Direct association
                </AtlasRow>
              )}
            />
            <EntityConversations id={id} kind="concept" />
          </>
        )}
      </ContextualDetail>
    );
  }
  const { skill } = record.detail;
  return (
    <ContextualDetail
      route={canonical}
      title={skill.capability}
      kind={`${kind} · ${DEPTHS[skill.depth]}`}
      readStatus={readStatus}
      intro={
        <div className="atlas-criterion">
          <strong>Success criterion</strong>
          <p className="lede">{skill.criterion}</p>
        </div>
      }
    >
      {({ domain, concept }) => (
        <>
          <SkillMastery id={id} />
          <Relation
            id={id}
            kind="skill_concepts"
            title="Related concepts"
            label="concepts"
            empty="This skill has no direct concept memberships yet."
            keyOf={(item) => item.id}
            row={(item) => (
              <AtlasRow
                key={item.id}
                title={item.name}
                href={atlasLink(
                  "concepts",
                  item.id,
                  item.id === concept ? { domain } : {},
                )}
              >
                Direct membership
              </AtlasRow>
            )}
          />
          <Relation
            id={id}
            kind="skill_prerequisites"
            title="Prerequisites"
            label="prerequisites"
            empty="No prerequisites recorded."
            keyOf={(item) => item.skillId}
            row={(item) => (
              <AtlasRow
                key={item.skillId}
                title={item.capability}
                href={atlasLink("skills", item.skillId)}
              >
                {DEPTHS[item.depth]}
              </AtlasRow>
            )}
          >
            <p className="atlas-status">
              Suggestions for what to revisit. Prerequisites never block
              learning or a correction.
            </p>
          </Relation>
          <Relation
            id={id}
            kind="skill_dependents"
            title="Dependent skills"
            label="dependents"
            empty="No dependent skills recorded."
            keyOf={(item) => item.skillId}
            row={(item) => (
              <AtlasRow
                key={item.skillId}
                title={item.capability}
                href={atlasLink("skills", item.skillId)}
              >
                {DEPTHS[item.depth]}
              </AtlasRow>
            )}
          />
          <EntityConversations id={id} kind="skill" />
        </>
      )}
    </ContextualDetail>
  );
}

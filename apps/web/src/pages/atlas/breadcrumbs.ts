import { useEffect, useRef } from "react";
import type { GraphDomain } from "@lemma/contracts";
import { ApiError, graphApi } from "../../api";
import {
  replaceRoute,
  type AtlasContext,
  type CanonicalRoute,
} from "../../router";
import { useAtlasRead, useAtlasScope } from "./data";
import { atlasLink, type Crumb } from "./ui";

type Membership = Parameters<typeof graphApi.membership>[0];

async function hasEdge(query: Membership) {
  try {
    const result = await graphApi.membership(query);
    if (result.kind !== query.kind)
      throw new Error("Unexpected membership response");
    return result.exists;
  } catch (error) {
    // The F2a probe deliberately cannot distinguish an unowned source from a missing one.
    if (error instanceof ApiError && error.status === 404) return false;
    throw error;
  }
}

export function useBreadcrumbs(
  { section, id, context }: CanonicalRoute,
  parent?: GraphDomain | null,
) {
  const scope = useAtlasScope();
  const domain = context.domain?.toLowerCase();
  const concept = context.concept?.toLowerCase();
  const parentRef = useRef(parent);
  parentRef.current = parent;
  const read = useAtlasRead<{ trail: Crumb[]; context: AtlasContext }>(
    async () => {
      const trail: Crumb[] = [];
      const verified: AtlasContext = {};
      const continueVisit = () => {
        if (!scope.canStart())
          throw new Error("Atlas visit is no longer available");
      };
      if (
        section === "domains" &&
        domain &&
        (await hasEdge({
          kind: "domain_parent",
          domainId: id,
          parentId: domain,
        }))
      ) {
        const currentParent = parentRef.current;
        if (currentParent?.id !== domain)
          throw new Error("Unexpected parent response");
        verified.domain = domain;
        trail.push({
          href: atlasLink("domains", domain),
          label: currentParent.name,
        });
      }
      if (
        section === "skills" &&
        concept &&
        (await hasEdge({
          kind: "concept_skill",
          conceptId: concept,
          skillId: id,
        }))
      ) {
        verified.concept = concept;
      }
      const conceptId = section === "concepts" ? id : verified.concept;
      if (conceptId && domain) {
        continueVisit();
        if (
          await hasEdge({ kind: "domain_concept", domainId: domain, conceptId })
        )
          verified.domain = domain;
      }
      continueVisit();
      if (section !== "domains") {
        const [domainDetail, conceptDetail] = await Promise.all([
          verified.domain && graphApi.getDomain(verified.domain),
          verified.concept && graphApi.getConcept(verified.concept),
        ]);
        if (domainDetail) {
          if (domainDetail.domain.id !== verified.domain)
            throw new Error("Unexpected domain response");
          trail.push({
            href: atlasLink("domains", domainDetail.domain.id),
            label: domainDetail.domain.name,
          });
        }
        if (conceptDetail) {
          if (conceptDetail.concept.id !== verified.concept)
            throw new Error("Unexpected concept response");
          trail.push({
            href: atlasLink("concepts", conceptDetail.concept.id, {
              domain: verified.domain,
            }),
            label: conceptDetail.concept.name,
          });
        }
      }
      return { trail, context: verified };
    },
    true,
    `atlas:breadcrumbs:${JSON.stringify({ section, id, domain, concept, parent: parent?.id })}`,
  );
  useEffect(() => {
    if (
      !read.value ||
      read.pending ||
      read.error !== undefined ||
      !scope.isLive()
    )
      return;
    const verified = read.value.context;
    if (verified.domain !== domain || verified.concept !== concept) {
      replaceRoute(atlasLink(section, id, verified));
    }
  }, [read.value, section, id, domain, concept, scope]);
  const value =
    section === "domains" &&
    read.value?.context.domain &&
    parent?.id === read.value.context.domain
      ? {
          ...read.value,
          trail: [
            { href: atlasLink("domains", parent.id), label: parent.name },
          ],
        }
      : read.value;
  return { ...read, value };
}

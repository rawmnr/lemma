import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react";
import {
  MAX_GRAPH_QUERY_LENGTH,
  type GraphSearchCandidate,
  type GraphSearchKind,
} from "@lemma/contracts";
import { graphApi } from "../api";
import { useAuth } from "../auth";
import { getRouteVisit, useRoute, type CanonicalRoute } from "../router";
import { AtlasConversationActions } from "./atlas/ConversationActions";
import { AtlasDetails } from "./atlas/Details";
import { ATLAS_PAGE_SIZE, AtlasRefresh, useAtlasPage } from "./atlas/data";
import {
  ReflectionNotice,
  useAtlasReflection,
  type AtlasReflection,
} from "./atlas/reflection";
import {
  atlasLink,
  AtlasIntro,
  AtlasRow,
  Breadcrumbs,
  CollectionStatus,
  CollectionTitle,
  DEPTHS,
} from "./atlas/ui";
import "./atlas/atlas.css";

function Roots() {
  const page = useAtlasPage(
    async (after) => {
      const { domains, nextAfter } = await graphApi.listDomains({
        after,
        limit: ATLAS_PAGE_SIZE,
      });
      if (domains.length > ATLAS_PAGE_SIZE)
        throw new Error("Unexpected root page");
      return { items: domains, nextAfter };
    },
    (domain) => domain.id,
    "atlas:domains:roots",
  );
  return (
    <section
      className="editorial-section"
      aria-labelledby="atlas-domains-heading"
      data-testid="atlas-domains"
    >
      <CollectionTitle
        id="atlas-domains-heading"
        title="Domains"
        label="domains"
        page={page}
      />
      {page.items && page.items.length > 0 && (
        <ul className="list">
          {page.items.map(({ id, name, description }) => (
            <AtlasRow href={atlasLink("domains", id)} title={name} key={id}>
              {description}
            </AtlasRow>
          ))}
        </ul>
      )}
      <CollectionStatus
        page={page}
        label="domains"
        empty="No domains yet. Your Atlas grows as you map subjects in learning conversations."
      />
      {!page.pending &&
        page.error === undefined &&
        page.items?.length === 0 && (
          <p className="atlas-next">
            <a href="#/">Start on Home</a>
            <a href="#/agent">Open Agent</a>
          </p>
        )}
    </section>
  );
}

const SEARCH_GROUPS = {
  concept: "Concepts",
  skill: "Skills",
  domain: "Domains",
} as const;

function candidateId(item: GraphSearchCandidate) {
  switch (item.kind) {
    case "domain":
      return item.domain.id;
    case "concept":
      return item.concept.id;
    case "skill":
      return item.skill.id;
  }
}

function SearchResults({
  kind,
  query,
}: {
  kind: GraphSearchKind;
  query: string;
}) {
  const title = SEARCH_GROUPS[kind];
  const label = title.toLowerCase();
  const page = useAtlasPage(
    async (after) => {
      const { candidates, nextAfter } = await graphApi.search(kind, query, {
        after,
        limit: ATLAS_PAGE_SIZE,
      });
      if (
        candidates.length > ATLAS_PAGE_SIZE ||
        candidates.some((item) => item.kind !== kind)
      ) {
        throw new Error("Unexpected search page");
      }
      return { items: candidates, nextAfter };
    },
    candidateId,
    `atlas:search:${kind}:${query}`,
  );
  return (
    <section
      className="editorial-section atlas-search-results"
      aria-labelledby={`atlas-result-${kind}`}
    >
      <CollectionTitle
        id={`atlas-result-${kind}`}
        title={title}
        label={label}
        page={page}
      />
      {page.items && page.items.length > 0 && (
        <ul className="list">
          {page.items.map((item) => {
            switch (item.kind) {
              case "domain":
                return (
                  <AtlasRow
                    key={item.domain.id}
                    title={item.domain.name}
                    href={atlasLink("domains", item.domain.id)}
                  >
                    {item.domain.description}
                  </AtlasRow>
                );
              case "concept":
                return (
                  <AtlasRow
                    key={item.concept.id}
                    title={item.concept.name}
                    href={atlasLink("concepts", item.concept.id)}
                  >
                    {item.concept.definition}
                  </AtlasRow>
                );
              case "skill":
                return (
                  <AtlasRow
                    key={item.skill.id}
                    title={item.skill.capability}
                    href={atlasLink("skills", item.skill.id)}
                  >
                    {DEPTHS[item.skill.depth]} · Criterion:{" "}
                    {item.skill.criterion}
                  </AtlasRow>
                );
            }
          })}
        </ul>
      )}
      <CollectionStatus
        page={page}
        label={label}
        empty={`No ${label} match “${query}”.`}
      />
    </section>
  );
}

function AtlasIndex() {
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState<{ query: string; visit: number }>();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = draft.trim();
    if (query)
      setSearch((prior) => ({ query, visit: (prior?.visit ?? 0) + 1 }));
  }
  return (
    <>
      {search && <Breadcrumbs trail={[]} current="Search" />}
      <AtlasIntro
        kind="Personal knowledge"
        title={search ? "Search your Atlas" : "Atlas"}
      >
        <p className="lede">
          {search
            ? "Search domains, concepts, and skills. Results open their own Atlas pages."
            : "A directory of the subjects you have begun to map."}
        </p>
        {!search && <AtlasConversationActions target={{ kind: "index" }} />}
      </AtlasIntro>
      <form className="search atlas-search" role="search" onSubmit={submit}>
        <input
          type="search"
          aria-label="Search Atlas"
          placeholder="Find a domain, concept or skill"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          maxLength={MAX_GRAPH_QUERY_LENGTH}
          required
        />
        <button type="submit" className="primary">
          Search
        </button>
        {search && (
          <button
            type="button"
            className="atlas-text-action"
            onClick={() => {
              setSearch(undefined);
              setDraft("");
            }}
          >
            Clear search
          </button>
        )}
      </form>
      {search ? (
        <>
          <p className="atlas-submitted-query" role="status">
            Results for <strong>“{search.query}”</strong>
          </p>
          {(Object.keys(SEARCH_GROUPS) as GraphSearchKind[]).map((kind) => (
            <SearchResults
              key={`${search.visit}:${kind}`}
              kind={kind}
              query={search.query}
            />
          ))}
        </>
      ) : (
        <Roots />
      )}
    </>
  );
}

function AtlasVisit({
  canonical,
  reflection,
  checkReflection,
}: {
  canonical: CanonicalRoute | null;
  reflection: AtlasReflection;
  checkReflection: () => void;
}) {
  const { sessionEpoch, isCurrentSession, canMutateSession, verifySession } =
    useAuth();
  const [generation, setGeneration] = useState(0);
  const [active, setActive] = useState(0);
  const [primed, setPrimed] = useState(false);
  const flights = useRef(new Set<symbol>());
  const primedRef = useRef(false);
  const mounted = useRef(true);
  const revalidating = useRef(false);
  const [refreshQueued, setRefreshQueued] = useState(false);
  const [preservePages, setPreservePages] = useState(false);
  const [quietRefresh, setQuietRefresh] = useState<boolean | undefined>();
  const committedRefresh = useRef(false);
  const lastReflection = useRef(reflection);

  useLayoutEffect(() => {
    if (!window.history.state?.atlasSection) window.scrollTo(0, 0);
  }, []);

  const track = useCallback(() => {
    const token = Symbol();
    flights.current.add(token);
    setActive(flights.current.size);
    return () => {
      if (flights.current.delete(token)) setActive(flights.current.size);
    };
  }, []);

  useEffect(() => {
    if (primedRef.current) {
      primedRef.current = false;
      setPrimed(false);
    }
  }, [generation]);

  const pending = primed || active > 0;

  const refresh = useCallback(
    (keepPages = false, quiet?: boolean) => {
      if (
        !isCurrentSession(sessionEpoch) ||
        !canMutateSession(sessionEpoch) ||
        !navigator.onLine
      )
        return;
      if (flights.current.size > 0) {
        setPreservePages((prior) => prior || keepPages);
        setQuietRefresh(quiet);
        setRefreshQueued(true);
        return;
      }
      if (primedRef.current) return;
      committedRefresh.current = false;
      primedRef.current = true;
      setRefreshQueued(false);
      setPreservePages(keepPages);
      setQuietRefresh(quiet);
      setPrimed(true);
      setGeneration((value) => value + 1);
    },
    [canMutateSession, isCurrentSession, sessionEpoch],
  );

  useEffect(() => {
    if (reflection !== lastReflection.current && reflection.kind === "terminal")
      committedRefresh.current = true;
    lastReflection.current = reflection;
    if (committedRefresh.current) {
      if (pending) {
        committedRefresh.current = false;
        setPreservePages(true);
        setQuietRefresh(true);
        setRefreshQueued(true);
      } else {
        refresh(true, true);
      }
    }
  }, [pending, reflection, refresh]);

  useEffect(() => {
    if (refreshQueued && !pending && !primedRef.current) {
      setRefreshQueued(false);
      refresh(preservePages, quietRefresh);
    }
  }, [pending, preservePages, quietRefresh, refresh, refreshQueued]);

  const revalidate = useCallback(
    async (quiet: boolean) => {
      if (
        document.visibilityState === "hidden" ||
        !mounted.current ||
        revalidating.current ||
        (quiet && (primedRef.current || flights.current.size > 0))
      )
        return;
      revalidating.current = true;
      const visit = getRouteVisit();
      try {
        const verification = await verifySession();
        if (
          verification.kind !== "confirmed" ||
          !mounted.current ||
          getRouteVisit() !== visit ||
          !isCurrentSession(sessionEpoch) ||
          !canMutateSession(sessionEpoch)
        )
          return;
        refresh(true, quiet);
        checkReflection();
      } finally {
        revalidating.current = false;
      }
    },
    [
      canMutateSession,
      checkReflection,
      isCurrentSession,
      refresh,
      sessionEpoch,
      verifySession,
    ],
  );

  const manualRefresh = useCallback(() => {
    void revalidate(false);
  }, [revalidate]);
  const automaticRefresh = useCallback(() => {
    void revalidate(true);
  }, [revalidate]);

  useEffect(() => {
    mounted.current = true;
    window.addEventListener("focus", automaticRefresh);
    window.addEventListener("online", automaticRefresh);
    window.addEventListener("pageshow", automaticRefresh);
    document.addEventListener("visibilitychange", automaticRefresh);
    return () => {
      mounted.current = false;
      window.removeEventListener("focus", automaticRefresh);
      window.removeEventListener("online", automaticRefresh);
      window.removeEventListener("pageshow", automaticRefresh);
      document.removeEventListener("visibilitychange", automaticRefresh);
    };
  }, [automaticRefresh]);

  function rememberSection(event: MouseEvent<HTMLDivElement>) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      !(event.target instanceof Element)
    )
      return;
    const source = event.target
      .closest("a.atlas-row")
      ?.closest("section")
      ?.getAttribute("aria-labelledby");
    // Remember structure, not private records. Back reopens the first bounded
    // slice and returns to this section instead of replaying old cursors.
    if (source)
      window.history.replaceState(
        { ...window.history.state, atlasSection: source },
        "",
      );
  }

  return (
    <AtlasRefresh
      value={{
        generation,
        pending,
        preservePages,
        quiet: quietRefresh,
        refresh: manualRefresh,
        track,
      }}
    >
      <div
        className={`editorial-page atlas-page${canonical ? "" : " atlas-index"}`}
        onClickCapture={rememberSection}
      >
        <ReflectionNotice reflection={reflection} />
        {canonical ? <AtlasDetails route={canonical} /> : <AtlasIndex />}
      </div>
    </AtlasRefresh>
  );
}

export function AtlasPage() {
  const { canonical } = useRoute();
  const { reflection, check } = useAtlasReflection();
  return (
    <AtlasVisit
      key={getRouteVisit()}
      canonical={canonical}
      reflection={reflection}
      checkReflection={check}
    />
  );
}

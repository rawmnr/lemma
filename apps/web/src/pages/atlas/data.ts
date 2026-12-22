import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type {
  GraphNeighborKind,
  GraphNeighborPage,
  TutorConversation,
} from "@lemma/contracts";
import { ApiError, askApi, graphApi } from "../../api";
import { useAuth } from "../../auth";
import {
  deleteMemorySWR,
  readMemorySWR,
  writeMemorySWR,
} from "../../cache/queryCache";
import { getRouteVisit } from "../../router";

export const ATLAS_PAGE_SIZE = 20;
// Cap cached search results; live pagination remains unrestricted.
const MAX_CACHED_ATLAS_PAGES = 5;

export const AtlasRefresh = createContext<{
  generation: number;
  pending: boolean;
  preservePages: boolean;
  quiet?: boolean | undefined;
  refresh: (preservePages?: boolean) => void;
  track?: () => () => void;
} | null>(null);

export function useAtlasScope() {
  const {
    sessionEpoch,
    isCurrentSession,
    canMutateSession,
    revalidateLostSession,
  } = useAuth();
  const visit = getRouteVisit();
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isLive = () =>
    mounted.current &&
    getRouteVisit() === visit &&
    isCurrentSession(sessionEpoch) &&
    canMutateSession(sessionEpoch) &&
    navigator.onLine;
  return {
    isLive,
    canStart: isLive,
    onError: (error: unknown) => {
      if (error instanceof ApiError && error.status === 401)
        revalidateLostSession();
    },
  };
}

function useRequest() {
  const scope = useAtlasScope();
  const request = useRef({
    sequence: 0,
    pending: false,
    end: null as (() => void) | null,
  });
  useLayoutEffect(
    () => () => {
      // StrictMode can remount effects without changing the route or session.
      request.current.end?.();
      request.current = {
        sequence: request.current.sequence + 1,
        pending: false,
        end: null,
      };
    },
    [],
  );
  return async function run<T>(
    load: (isCurrent: () => boolean) => Promise<T>,
    onStart: () => void,
    onSuccess: (value: T) => void,
    onFailure: (error: unknown) => void,
    replace: boolean,
    track?: () => () => void,
  ) {
    if (!scope.canStart() || (request.current.pending && !replace)) return;
    const sequence = ++request.current.sequence;
    request.current.end?.();
    request.current.end = track ? track() : null;
    request.current.pending = true;
    const isCurrent = () =>
      scope.isLive() && request.current.sequence === sequence;
    onStart();
    try {
      const value = await load(isCurrent);
      if (isCurrent()) onSuccess(value);
    } catch (error) {
      if (isCurrent()) {
        onFailure(error);
        scope.onError(error);
      }
    } finally {
      if (request.current.sequence === sequence) {
        request.current.pending = false;
        request.current.end?.();
        request.current.end = null;
      }
    }
  };
}

function denied(error: unknown) {
  return (
    error instanceof ApiError && (error.status === 403 || error.status === 404)
  );
}

function usePageRead(
  read: (preservePages: boolean) => void,
  coordinated = true,
  key?: string,
) {
  const run = useEffectEvent(read);
  const { verifyingIdentity, identityConfirmed } = useAuth();
  const refresh = useContext(AtlasRefresh);
  const generation = coordinated ? (refresh?.generation ?? 0) : 0;
  const last = useRef<
    { generation: number; key: string | undefined } | undefined
  >(undefined);
  const recovering = useRef(false);
  useEffect(() => {
    if (!identityConfirmed || verifyingIdentity) {
      last.current = undefined;
      recovering.current = true;
      return;
    }
    if (last.current?.generation !== generation || last.current?.key !== key) {
      last.current = { generation, key };
      const preservePages = recovering.current;
      recovering.current = false;
      run(preservePages);
    }
  }, [generation, identityConfirmed, verifyingIdentity, key]);
  useEffect(
    () => () => {
      last.current = undefined;
    },
    [],
  );
}

export function useAtlasRead<T>(
  load: () => Promise<T>,
  coordinated = true,
  cacheKey?: string,
) {
  const { sessionEpoch, workspaceOffline } = useAuth();
  const cacheEnabled = !workspaceOffline;
  const scopedKey = `${sessionEpoch}:${cacheKey ?? ""}:${cacheEnabled}`;
  const cached =
    cacheEnabled && cacheKey
      ? readMemorySWR<T>(sessionEpoch, cacheKey)
      : undefined;
  const [state, setState] = useState<{
    value: T | undefined;
    pending: boolean;
    error?: unknown;
    quiet?: boolean;
  }>(() => ({
    value: cached,
    pending: true,
    quiet: cached !== undefined,
  }));
  const [stateKey, setStateKey] = useState(scopedKey);
  const run = useRequest();
  const refreshCtx = useContext(AtlasRefresh);
  const track = coordinated ? refreshCtx?.track : undefined;
  const start = (
    replace: boolean,
    trackFlight?: () => () => void,
    quiet?: boolean,
  ) =>
    void run(
      load,
      () => {
        const current =
          stateKey === scopedKey
            ? state.value
            : cacheEnabled && cacheKey
              ? readMemorySWR<T>(sessionEpoch, cacheKey)
              : undefined;
        setState({
          value: current,
          pending: true,
          quiet: quiet ?? current !== undefined,
        });
        setStateKey(scopedKey);
      },
      (value) => {
        if (cacheKey) writeMemorySWR(sessionEpoch, cacheKey, value);
        setState({ value, pending: false, quiet: false });
        setStateKey(scopedKey);
      },
      (error) => {
        if (denied(error) && cacheKey) deleteMemorySWR(sessionEpoch, cacheKey);
        const value = denied(error)
          ? undefined
          : stateKey === scopedKey
            ? state.value
            : cacheEnabled && cacheKey
              ? readMemorySWR<T>(sessionEpoch, cacheKey)
              : undefined;
        setState({ value, error, pending: false, quiet: false });
        setStateKey(scopedKey);
      },
      replace,
      trackFlight,
    );
  usePageRead(
    () => start(true, track, refreshCtx?.quiet),
    coordinated,
    scopedKey,
  );
  const value = !cacheEnabled
    ? undefined
    : stateKey === scopedKey
      ? state.value
      : cacheKey
        ? readMemorySWR<T>(sessionEpoch, cacheKey)
        : undefined;
  return {
    ...state,
    value,
    error: stateKey === scopedKey ? state.error : undefined,
    pending: stateKey === scopedKey ? state.pending : true,
    quiet: stateKey === scopedKey ? state.quiet : value !== undefined,
    refresh: () => start(true, undefined, false),
    retry: () => start(false, undefined, false),
  };
}

type Slice<T> = { items: T[]; nextAfter: string | null };

type CachedAtlasPage<T> = {
  items: T[];
  firstPage?: T[];
  nextAfter: string | null;
  pagesLoaded: number;
  generation: number;
};

export type PagedCollection<T> = {
  items: T[] | undefined;
  nextAfter: string | null;
  pending: boolean;
  continuing: boolean;
  refreshing?: boolean;
  error?: unknown;
  failedContinuation: boolean;
  generation: number;
  more: () => void;
  retry: () => void;
  refresh: () => void;
};

export function useAtlasPage<T>(
  load: (after: string | null) => Promise<Slice<T>>,
  keyOf: (item: T) => string,
  cacheKey?: string,
): PagedCollection<T> {
  const { sessionEpoch, workspaceOffline } = useAuth();
  const cacheEnabled = !workspaceOffline;
  const scopedKey = `${sessionEpoch}:${cacheKey ?? ""}:${cacheEnabled}`;
  const cached =
    cacheEnabled && cacheKey
      ? readMemorySWR<CachedAtlasPage<T>>(sessionEpoch, cacheKey)
      : undefined;
  const [state, setState] = useState<
    Omit<PagedCollection<T>, "more" | "retry" | "refresh">
  >(() => ({
    items: cached?.items,
    nextAfter: cached?.nextAfter ?? null,
    pending: true,
    continuing: false,
    refreshing: false,
    failedContinuation: false,
    generation: cached?.generation ?? 0,
  }));
  const [stateKey, setStateKey] = useState(scopedKey);
  const run = useRequest();
  const refreshCtx = useContext(AtlasRefresh);
  // Pages actually applied to the collection. Preservation may replay at
  // most this many pages, so a shrunken or duplicate-heavy source can never
  // drive an unbounded fetch on refresh.
  const pagesLoaded = useRef(cached?.pagesLoaded ?? 0);
  const firstPageItems = useRef(cached?.firstPage ?? []);
  function read(
    after: string | null,
    replace: boolean,
    trackFlight?: () => () => void,
    preserveBudget = 0,
    preserveItems = 0,
    quiet = false,
  ) {
    let replays = 0;
    const currentCache =
      cacheEnabled && cacheKey
        ? readMemorySWR<CachedAtlasPage<T>>(sessionEpoch, cacheKey)
        : undefined;
    if (stateKey !== scopedKey) {
      pagesLoaded.current = currentCache?.pagesLoaded ?? 0;
      firstPageItems.current =
        currentCache?.firstPage ??
        currentCache?.items.slice(0, ATLAS_PAGE_SIZE) ??
        [];
    }
    void run(
      async (isCurrent) => {
        let page = await load(after);
        if (after !== null && after === page.nextAfter)
          throw new Error("Continuation did not advance");
        const firstPage = after === null ? page.items : undefined;
        if (after === null && preserveBudget > 0) {
          const loaded = new Set(page.items.map(keyOf));
          // One traversal's cursors; a cursor seen twice means the server
          // oscillates and the replay would never converge.
          const requested = new Set<string | null>();
          while (
            replays + 1 < preserveBudget &&
            loaded.size < preserveItems &&
            page.nextAfter !== null &&
            isCurrent()
          ) {
            if (requested.has(page.nextAfter))
              throw new Error("Continuation cycle");
            requested.add(page.nextAfter);
            // The loop-top `isCurrent()` fence above re-verifies route,
            // session and request ownership before every continuation
            // request, so a stale replay stops without results.
            const next = await load(page.nextAfter);
            replays += 1;
            if (next.nextAfter !== null && requested.has(next.nextAfter))
              throw new Error("Continuation cycle");
            for (const item of next.items) {
              const key = keyOf(item);
              if (!loaded.has(key)) loaded.add(key);
            }
            page = {
              items: [...page.items, ...next.items],
              nextAfter: next.nextAfter,
            };
          }
        }
        return { ...page, firstPage };
      },
      () => {
        const previous =
          stateKey === scopedKey
            ? state
            : {
                items: currentCache?.items,
                nextAfter: currentCache?.nextAfter ?? null,
                pending: true,
                continuing: false,
                failedContinuation: false,
                generation: currentCache?.generation ?? 0,
              };
        setState({
          ...previous,
          pending: true,
          continuing: after !== null,
          refreshing:
            after === null &&
            Boolean(previous.items) &&
            !previous.pending &&
            !quiet,
          error: undefined,
        });
        setStateKey(scopedKey);
      },
      ({ items, nextAfter, firstPage }) => {
        const priorPagesLoaded = pagesLoaded.current;
        const oldItems =
          stateKey === scopedKey ? state.items : currentCache?.items;
        const previousFirstPage =
          stateKey === scopedKey
            ? firstPageItems.current
            : (currentCache?.firstPage ??
              currentCache?.items.slice(0, ATLAS_PAGE_SIZE) ??
              []);
        let preservedTail: T[] = [];
        if (
          after === null &&
          preserveBudget === 0 &&
          priorPagesLoaded > 1 &&
          oldItems
        ) {
          const firstPageKeys = new Set(previousFirstPage.map(keyOf));
          preservedTail = oldItems.filter(
            (item) => !firstPageKeys.has(keyOf(item)),
          );
        }
        pagesLoaded.current =
          after === null
            ? Math.max(
                1 + replays,
                preservedTail.length > 0 ? priorPagesLoaded : 1,
              )
            : priorPagesLoaded + 1;
        const combined = after !== null ? (oldItems?.slice() ?? []) : [];
        const seen = new Set(combined.map(keyOf));
        for (const item of items) {
          const key = keyOf(item);
          if (!seen.has(key)) {
            seen.add(key);
            combined.push(item);
          }
        }
        for (const item of preservedTail) {
          const key = keyOf(item);
          if (!seen.has(key)) {
            seen.add(key);
            combined.push(item);
          }
        }
        const priorGeneration =
          stateKey === scopedKey
            ? state.generation
            : (currentCache?.generation ?? 0);
        const generation = priorGeneration + (after === null ? 1 : 0);
        const nextFirstPage =
          after === null ? (firstPage ?? items) : previousFirstPage;
        firstPageItems.current = nextFirstPage;
        if (cacheKey && pagesLoaded.current <= MAX_CACHED_ATLAS_PAGES) {
          writeMemorySWR(sessionEpoch, cacheKey, {
            items: combined,
            firstPage: nextFirstPage,
            nextAfter,
            pagesLoaded: pagesLoaded.current,
            generation,
          });
        }
        setState({
          items: combined,
          nextAfter,
          pending: false,
          continuing: false,
          refreshing: false,
          failedContinuation: false,
          generation,
        });
        setStateKey(scopedKey);
      },
      (error) => {
        if (denied(error) && cacheKey) deleteMemorySWR(sessionEpoch, cacheKey);
        setState((old) => ({
          ...old,
          ...(denied(error) ? { items: undefined, nextAfter: null } : {}),
          pending: false,
          continuing: false,
          refreshing: false,
          error,
          failedContinuation: after !== null && !denied(error),
        }));
      },
      replace,
      trackFlight,
    );
  }
  usePageRead(
    (recovering) => {
      const preservePages = recovering || Boolean(refreshCtx?.preservePages);
      const restored =
        stateKey === scopedKey
          ? state
          : cacheKey
            ? {
                items: cached?.items,
                nextAfter: cached?.nextAfter ?? null,
                pending: true,
                continuing: false,
                failedContinuation: false,
                generation: cached?.generation ?? 0,
              }
            : state;
      const pageCount =
        stateKey === scopedKey
          ? pagesLoaded.current
          : (cached?.pagesLoaded ?? 0);
      pagesLoaded.current = pageCount;
      read(
        null,
        true,
        refreshCtx?.track,
        preservePages ? pageCount : 0,
        preservePages ? (restored.items?.length ?? 0) : 0,
        refreshCtx?.quiet ?? Boolean(restored.items),
      );
    },
    true,
    scopedKey,
  );
  const visibleState = !cacheEnabled
    ? {
        ...state,
        items: undefined,
        nextAfter: null,
        pending: true,
        continuing: false,
        failedContinuation: false,
        error: undefined,
      }
    : stateKey === scopedKey
      ? state
      : cacheKey
        ? {
            ...state,
            items: cached?.items,
            nextAfter: cached?.nextAfter ?? null,
            pending: true,
            continuing: false,
            failedContinuation: false,
            generation: cached?.generation ?? 0,
            error: undefined,
          }
        : state;
  return {
    ...visibleState,
    more: () => {
      if (visibleState.nextAfter !== null) read(visibleState.nextAfter, false);
    },
    retry: () =>
      read(
        visibleState.failedContinuation ? visibleState.nextAfter : null,
        false,
      ),
    refresh: () => read(null, true),
  };
}

type NeighborsByKind = {
  [Page in GraphNeighborPage as Page["kind"]]: Page["items"][number];
};
export type AtlasNeighbor<K extends GraphNeighborKind> = NeighborsByKind[K];

export function useNeighbors<K extends GraphNeighborKind>(
  id: string,
  kind: K,
  keyOf: (item: AtlasNeighbor<K>) => string,
) {
  return useAtlasPage<AtlasNeighbor<K>>(
    async (after) => {
      const page = await graphApi.neighbors(kind, id, {
        after,
        limit: ATLAS_PAGE_SIZE,
      });
      if (page.kind !== kind || page.items.length > ATLAS_PAGE_SIZE) {
        throw new Error("Unexpected relationship page");
      }
      return {
        items: page.items as AtlasNeighbor<K>[],
        nextAfter: page.nextAfter,
      };
    },
    keyOf,
    `atlas:neighbors:${kind}:${id}`,
  );
}
export type EntityConversationSubjectKind = "domain" | "concept" | "skill";

/**
 * P2.0-F (#59): paged read of the owner's global conversations attached to
 * one Atlas entity. Uses the same keyset page machinery as the other Atlas
 * listings (bounded pages, Load more, coordinated refresh, preservation
 * replay); the server page `{ conversations, nextBefore }` is mapped onto
 * the generic `{ items, nextAfter }` slice.
 */
export function useEntityConversations(
  id: string,
  kind: EntityConversationSubjectKind,
): PagedCollection<TutorConversation> {
  return useAtlasPage<TutorConversation>(
    async (before) => {
      const page = await askApi.subjectConversations(
        kind,
        id,
        before,
        ATLAS_PAGE_SIZE,
      );
      if (page.conversations.length > ATLAS_PAGE_SIZE)
        throw new Error("Unexpected conversations page");
      return { items: page.conversations, nextAfter: page.nextBefore };
    },
    (conv) => conv.id,
    `atlas:conversations:${kind}:${id}`,
  );
}

import {
  REFLECTION_MAX_ACTIVE_PER_OWNER,
  runDetailSchema,
  runSummarySchema,
  type ReflectionOutcome,
  type RunSummary,
} from "@lemma/contracts";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { ApiError, runsApi } from "../../api";
import { useAuth } from "../../auth";
import { parseRouteHash } from "../../router";

const ACTIVE_STATUSES = [
  "queued",
  "running",
  "cancellation_requested",
] as const;
const runListSchema = runSummarySchema.array();
const POLL_INTERVAL = 5_000;
const TRACK_LIMIT = 60_000;

const OUTCOME_LABELS = {
  published: "Atlas update published.",
  no_change: "Atlas update finished with no changes.",
  rejected: "Atlas update rejected. No changes were published.",
  cancelled: "Atlas update cancelled.",
  failed: "Atlas update failed.",
  unreported: "Atlas update finished without a reported outcome.",
} satisfies Record<
  ReflectionOutcome | "cancelled" | "failed" | "unreported",
  string
>;

export type AtlasReflection =
  | { kind: "idle" | "active" | "unverified" | "timeout" }
  | { kind: "terminal"; outcome: keyof typeof OUTCOME_LABELS };

const IDLE: AtlasReflection = { kind: "idle" };

export function useAtlasReflection() {
  const {
    sessionEpoch,
    verifyingIdentity,
    identityConfirmed,
    canMutateSession,
    revalidateLostSession,
  } = useAuth();
  const [reflection, setReflection] = useState<AtlasReflection>(IDLE);
  const start = useRef<() => void>(() => undefined);
  const check = useCallback(() => start.current(), []);
  const canRead = useEffectEvent(() => canMutateSession(sessionEpoch));
  const onUnauthorized = useEffectEvent(revalidateLostSession);

  useEffect(() => {
    setReflection(IDLE);
    if (verifyingIdentity || !identityConfirmed) return;
    let controller: AbortController | undefined;
    let nextPoll: number | undefined;
    let deadline: number | undefined;
    const available = () => {
      const route = parseRouteHash(window.location.hash);
      return (
        route.segments[0] === "atlas" &&
        !route.notFound &&
        document.visibilityState !== "hidden" &&
        canRead()
      );
    };
    const stop = () => {
      controller?.abort();
      controller = undefined;
      window.clearTimeout(nextPoll);
      window.clearTimeout(deadline);
    };
    const suspend = () => {
      stop();
      setReflection((prior) => (prior.kind === "active" ? IDLE : prior));
    };
    async function observe(signal: AbortSignal, expiresAt: number) {
      const live = () =>
        !signal.aborted && performance.now() < expiresAt && available();
      const ids = new Set<string>();
      let incomplete = false;
      for (const status of ACTIVE_STATUSES) {
        let result: RunSummary[];
        try {
          result = runListSchema.parse(
            await runsApi.list(
              { type: "reflection", status },
              AbortSignal.any([signal, AbortSignal.timeout(POLL_INTERVAL)]),
            ),
          );
        } catch (error) {
          if (!live()) return;
          if (error instanceof ApiError && error.status === 401) {
            suspend();
            onUnauthorized();
            return;
          }
          incomplete = true;
          continue;
        }
        if (
          result.some(
            (run) => run.status !== status || run.runType !== "reflection",
          )
        ) {
          incomplete = true;
          continue;
        }
        for (const { id } of result) {
          if (ids.size < REFLECTION_MAX_ACTIVE_PER_OWNER) ids.add(id);
        }
      }
      if (!live()) return;
      if (ids.size === 0) {
        stop();
        if (incomplete) setReflection({ kind: "unverified" });
        return;
      }
      setReflection({ kind: "active" });
      const schedule = () => {
        nextPoll = window.setTimeout(() => void poll(), POLL_INTERVAL);
      };
      async function poll() {
        if (!live()) return;
        for (const id of ids) {
          try {
            const run = runDetailSchema.parse(await runsApi.detail(id, signal));
            if (!live()) return;
            if (run.id !== id || run.runType !== "reflection") continue;
            const outcome =
              run.status === "succeeded"
                ? (run.reflection?.mutationOutcome ?? "unreported")
                : run.status === "failed" || run.status === "cancelled"
                  ? run.status
                  : null;
            if (!outcome) continue;
            stop();
            setReflection({ kind: "terminal", outcome });
            return;
          } catch (error) {
            if (!live()) return;
            if (error instanceof ApiError && error.status === 401) {
              suspend();
              onUnauthorized();
              return;
            }
          }
        }
        schedule();
      }
      schedule();
    }

    function begin() {
      if (controller || !available()) return;
      controller = new AbortController();
      setReflection((prior) => (prior.kind === "terminal" ? prior : IDLE));
      const expiresAt = performance.now() + TRACK_LIMIT;
      deadline = window.setTimeout(() => {
        const report = available();
        stop();
        if (report) setReflection({ kind: "timeout" });
      }, TRACK_LIMIT);
      void observe(controller.signal, expiresAt);
    }
    function visibility() {
      if (document.visibilityState === "hidden") suspend();
    }

    start.current = begin;
    queueMicrotask(() => {
      if (start.current === begin) begin();
    });
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pageshow", suspend);
    window.addEventListener("offline", suspend);
    return () => {
      start.current = () => undefined;
      stop();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pageshow", suspend);
      window.removeEventListener("offline", suspend);
    };
  }, [identityConfirmed, sessionEpoch, verifyingIdentity]);

  return {
    reflection: verifyingIdentity || !identityConfirmed ? IDLE : reflection,
    check,
  };
}

export function ReflectionNotice({
  reflection,
}: {
  reflection: AtlasReflection;
}) {
  const message =
    reflection.kind === "terminal"
      ? OUTCOME_LABELS[reflection.outcome]
      : reflection.kind === "active"
        ? "Updating your Atlas…"
        : reflection.kind === "timeout"
          ? "Atlas update still unconfirmed. Refresh page to check again."
          : reflection.kind === "unverified"
            ? "Could not check for Atlas updates. Refresh page to check again."
            : null;
  return message ? (
    <p className="atlas-status" role="status">
      {message}
    </p>
  ) : null;
}

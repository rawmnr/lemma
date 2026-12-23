import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, askApi, graphApi, onboardingApi } from "../api";
import { useAuth } from "../auth";
import { formatDate } from "../format";
import { NewLearningComposer } from "../learningSession";
import { listDownloads, readLastOpenedLesson } from "../offline";
import { readMemorySWR, writeMemorySWR } from "../cache/queryCache";
import { getRouteVisit, navigate } from "../router";
import { ErrorBox } from "../ui";

const loadDomains = () => graphApi.listDomains({ limit: 3 });

function useHomeRead<T>(
  load: () => Promise<T>,
  enabled: boolean,
  key: string,
  cache = true,
  requireConfirmedIdentity = true,
) {
  const {
    canMutateSession,
    identityConfirmed,
    isCurrentSession,
    sessionEpoch,
    verifyingIdentity,
    verifySession,
  } = useAuth();
  const authRef = useRef({ canMutateSession, isCurrentSession, sessionEpoch });
  authRef.current = { canMutateSession, isCurrentSession, sessionEpoch };
  const identityReadiness = requireConfirmedIdentity
    ? identityConfirmed && !verifyingIdentity
    : undefined;
  const scopedKey = `${sessionEpoch}:${key}`;
  const [result, setResult] = useState<{
    key: string;
    data: T | undefined;
    failed: boolean;
    pending: boolean;
  }>(() => ({
    key: scopedKey,
    data: cache && enabled ? readMemorySWR<T>(sessionEpoch, key) : undefined,
    failed: false,
    pending: true,
  }));
  const [version, setVersion] = useState(0);
  const requestVersion = useRef(0);
  const resultRef = useRef(result);
  resultRef.current = result;
  const inFlightRequest = useRef<number | null>(null);
  const retryAfterVerification = useRef<string | null>(null);
  const previousIdentityReadiness = useRef(identityReadiness);
  useEffect(() => {
    const auth = authRef.current;
    if (!enabled) return;
    if (requireConfirmedIdentity && !auth.canMutateSession(sessionEpoch)) {
      if (
        resultRef.current.key !== scopedKey ||
        resultRef.current.pending ||
        inFlightRequest.current !== null
      )
        retryAfterVerification.current = scopedKey;
      return;
    }
    const requestId = ++requestVersion.current;
    inFlightRequest.current = requestId;
    let live = true;
    const current = () =>
      live &&
      requestVersion.current === requestId &&
      authRef.current.sessionEpoch === sessionEpoch &&
      (requireConfirmedIdentity
        ? authRef.current.canMutateSession(sessionEpoch)
        : authRef.current.isCurrentSession(sessionEpoch));
    const cached = cache ? readMemorySWR<T>(sessionEpoch, key) : undefined;
    setResult({ key: scopedKey, data: cached, failed: false, pending: true });
    void load()
      .then((value) => {
        if (inFlightRequest.current === requestId)
          inFlightRequest.current = null;
        if (!current()) return;
        if (cache) writeMemorySWR(sessionEpoch, key, value);
        setResult({
          key: scopedKey,
          data: value,
          failed: false,
          pending: false,
        });
      })
      .catch((error: unknown) => {
        if (inFlightRequest.current === requestId)
          inFlightRequest.current = null;
        if (!current()) return;
        // A failed request is not proof of revocation; retain this collection's stale value.
        setResult((old) => ({
          key: scopedKey,
          data: old.key === scopedKey ? old.data : cached,
          failed: true,
          pending: false,
        }));
        if (error instanceof ApiError && error.status === 401) verifySession();
      });
    return () => {
      live = false;
      if (inFlightRequest.current === requestId) inFlightRequest.current = null;
    };
  }, [
    enabled,
    load,
    version,
    key,
    cache,
    requireConfirmedIdentity,
    isCurrentSession,
    canMutateSession,
    sessionEpoch,
    verifySession,
  ]);
  useEffect(() => {
    const previous = previousIdentityReadiness.current;
    previousIdentityReadiness.current = identityReadiness;
    if (
      !enabled ||
      !requireConfirmedIdentity ||
      identityReadiness === undefined
    )
      return;
    if (!identityReadiness) {
      if (
        resultRef.current.key !== scopedKey ||
        resultRef.current.pending ||
        inFlightRequest.current !== null
      )
        retryAfterVerification.current = scopedKey;
      return;
    }
    if (previous === false && retryAfterVerification.current === scopedKey) {
      retryAfterVerification.current = null;
      setVersion((previousVersion) => previousVersion + 1);
    }
  }, [enabled, identityReadiness, requireConfirmedIdentity, scopedKey]);
  const current = result.key === scopedKey;
  return {
    data: current ? result.data : undefined,
    setData: (data: T) => {
      const auth = authRef.current;
      if (
        auth.sessionEpoch !== sessionEpoch ||
        !(requireConfirmedIdentity
          ? auth.canMutateSession(sessionEpoch)
          : auth.isCurrentSession(sessionEpoch))
      )
        return;
      requestVersion.current += 1;
      inFlightRequest.current = null;
      if (cache) writeMemorySWR(sessionEpoch, key, data);
      const next = { key: scopedKey, data, failed: false, pending: false };
      resultRef.current = next;
      setResult(next);
    },
    pending: current && result.pending,
    failed: current && result.failed,
    retry: () => setVersion((previous) => previous + 1),
  };
}

function ReadNotice({
  name,
  read,
}: {
  name: string;
  read: {
    data: unknown;
    failed: boolean;
    pending: boolean;
    retry: () => void;
  };
}) {
  if (read.failed)
    return (
      <div className="actions">
        <ErrorBox
          message={`Could not load ${name}.${read.data === undefined ? "" : " Showing the last loaded data."}`}
        />
        <button className="secondary" type="button" onClick={read.retry}>
          Retry {name}
        </button>
      </div>
    );
  if (read.data === undefined) return <p role="status">Loading {name}…</p>;
  return null;
}

export function HomePage() {
  const {
    me,
    workspaceOffline: offline,
    isCurrentSession,
    sessionEpoch,
    revalidateLostSession,
    canMutateSession,
    verifyingIdentity,
  } = useAuth();
  const ownerId = me?.id ?? "";
  const loadDownloads = useCallback(() => listDownloads(ownerId), [ownerId]);
  const loadLastLesson = useCallback(
    async () => readLastOpenedLesson(ownerId),
    [ownerId],
  );
  const downloads = useHomeRead(
    loadDownloads,
    !!me,
    `local:downloads:${ownerId}`,
    false,
    false,
  );
  const lastLesson = useHomeRead(
    loadLastLesson,
    !!me,
    `local:last-opened:${ownerId}`,
    false,
    false,
  );
  const onboarding = useHomeRead(
    onboardingApi.get,
    !!me && !offline,
    "home:onboarding",
  );
  const conversations = useHomeRead(
    askApi.globalConversations,
    !!me && !offline,
    "home:global-conversations",
  );
  const domains = useHomeRead(
    loadDomains,
    !!me && !offline,
    "home:domains:first-3",
  );
  const onboardingLatch = useRef(false);
  const [onboardingBusy, setOnboardingBusy] = useState(false);
  const [onboardingError, setOnboardingError] = useState("");
  if (!me) return null;

  const saved = lastLesson.data;
  const downloaded =
    saved && downloads.data?.some((entry) => entry.docId === saved.docId);
  const reading = saved && (!offline || downloaded) ? saved : undefined;
  const conversation = conversations.data?.[0];
  const state = onboarding.data;
  const optionalOnboarding =
    state?.status === "not_started" || state?.status === "active";

  async function changeOnboarding(action: "start" | "skip") {
    if (offline || onboardingLatch.current || !canMutateSession(sessionEpoch))
      return;
    onboardingLatch.current = true;
    setOnboardingBusy(true);
    setOnboardingError("");
    const visit = getRouteVisit();
    const current = () =>
      isCurrentSession(sessionEpoch) && getRouteVisit() === visit;
    try {
      if (action === "skip") {
        const result = await onboardingApi.skip();
        if (current()) onboarding.setData(result);
      } else {
        const result = await onboardingApi.start();
        if (current()) {
          onboarding.setData(result.state);
          navigate(`/agent/${encodeURIComponent(result.conversation.id)}`);
        }
      }
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 401)
        revalidateLostSession();
      else
        setOnboardingError(
          error instanceof Error
            ? error.message
            : "Could not update onboarding.",
        );
    } finally {
      onboardingLatch.current = false;
      if (current()) setOnboardingBusy(false);
    }
  }

  const resumeReading = reading && (
    <section className="editorial-section">
      <h2>{offline ? "Continue reading" : "Resume reading"}</h2>
      <a
        className="row-link editorial-row"
        href={`#/documents/${encodeURIComponent(reading.docId)}`}
      >
        <span className="row-main">
          <strong>{reading.title}</strong>
          <span className="muted small">
            {offline
              ? "Available offline"
              : `Last opened ${formatDate(reading.openedAt)}`}
          </span>
        </span>
      </a>
    </section>
  );
  const deviceDownloads = (
    <section className="editorial-section" aria-labelledby="home-downloads">
      <h2 id="home-downloads">Downloaded lessons</h2>
      <ReadNotice name="downloads" read={downloads} />
      {downloads.data?.length === 0 && (
        <p>No lessons downloaded on this device.</p>
      )}
      {downloads.data && downloads.data.length > 0 && (
        <ul className="list">
          {downloads.data.map((entry) => (
            <li key={entry.docId}>
              <a
                className="row-link editorial-row"
                href={`#/documents/${encodeURIComponent(entry.docId)}`}
              >
                <span className="row-main">
                  <strong>{entry.title}</strong>
                  <span className="muted small">Available offline</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  if (offline)
    return (
      <div className="stack">
        <div>
          <p className="eyebrow">Learning journal</p>
          <h1 className="editorial-title">Home</h1>
          <p className="lede">
            Continue with a lesson downloaded on this device.
          </p>
        </div>
        <p className="offline-banner" role="status">
          Offline — downloaded lessons are available. Atlas, conversations, and
          online learning need a connection.
        </p>
        {resumeReading}
        <ReadNotice name="saved reading position" read={lastLesson} />
        {deviceDownloads}
      </div>
    );

  return (
    <div className="editorial-home stack">
      <div>
        <h1 className="editorial-title hero-title">
          What would you like to understand?
        </h1>
        <NewLearningComposer origin="home" />
      </div>
      <div className="home-continuity">
        {resumeReading}
        <ReadNotice name="saved reading position" read={lastLesson} />
        {(conversation ||
          conversations.failed ||
          conversations.data === undefined) && (
          <section className="editorial-section">
            <h2>Resume a conversation</h2>
            <ReadNotice name="conversations" read={conversations} />
            {conversation && (
              <a
                className="row-link editorial-row"
                href={`#/agent/${encodeURIComponent(conversation.id)}`}
              >
                <span className="row-main">
                  <strong>
                    {conversation.title ?? "Learning conversation"}
                  </strong>
                  <span className="muted small">
                    Updated {formatDate(conversation.updatedAt)}
                  </span>
                </span>
              </a>
            )}
          </section>
        )}
      </div>
      {(optionalOnboarding || onboarding.failed || state === undefined) && (
        <section className="editorial-section">
          <h2>
            Getting to know you <span className="muted small">· Optional</span>
          </h2>
          <ReadNotice name="onboarding" read={onboarding} />
          <ErrorBox message={onboardingError} />
          {optionalOnboarding && (
            <>
              <p>
                Tell LEMMA how you like to learn, or start with your question
                above.
              </p>
              <div className="actions">
                <button
                  type="button"
                  className="secondary"
                  data-testid="home-onboarding"
                  disabled={onboardingBusy || verifyingIdentity}
                  onClick={() => void changeOnboarding("start")}
                >
                  {state.status === "active"
                    ? "Resume onboarding"
                    : "Start onboarding"}
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={onboardingBusy || verifyingIdentity}
                  onClick={() => void changeOnboarding("skip")}
                >
                  Skip onboarding
                </button>
              </div>
            </>
          )}
        </section>
      )}
      {(!domains.data || domains.data.domains.length > 0 || domains.failed) && (
        <section className="editorial-section">
          <h2>Open a domain</h2>
          <ReadNotice name="domains" read={domains} />
          {domains.data && (
            <ul className="list">
              {domains.data.domains.map((domain) => (
                <li key={domain.id}>
                  <a
                    className="row-link editorial-row"
                    href={`#/atlas/domains/${encodeURIComponent(domain.id)}`}
                  >
                    <span className="row-main">
                      <strong>{domain.name}</strong>
                      {domain.description && (
                        <span className="muted small">
                          {domain.description}
                        </span>
                      )}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
          {domains.data?.nextAfter && (
            <a className="row-link editorial-row" href="#/atlas">
              Open Atlas
            </a>
          )}
        </section>
      )}
      {(downloads.failed || (downloads.data?.length ?? 0) > 0) &&
        deviceDownloads}
    </div>
  );
}

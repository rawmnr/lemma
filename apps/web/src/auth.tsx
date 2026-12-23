import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ApiError, authApi, meApi } from "./api";
import { sendLogout } from "./inkBridge";
import { clearOfflineData } from "./offline";
import { beginMemorySWRSession } from "./cache/queryCache";
import { navigate } from "./router";
import type { Me } from "./types";

/**
 * Last signed-in account, recorded only after a successful authenticated
 * /api/me. It lets the app reopen downloaded lessons while offline; a 401
 * (revoked session) removes it together with all private cached content.
 */
const LAST_ACCOUNT_KEY = "lemma:last-account:v1";

/**
 * Explicit local logout marker. Set by signOut (including a failed-network
 * logout) and cleared only by a voluntary sign-in. While set, neither an
 * offline restore nor a still-valid server cookie may resurrect a session.
 */
const LOCAL_LOGOUT_KEY = "lemma:local-logout:v1";

function readLastAccount(): Me | null {
  const raw = window.localStorage.getItem(LAST_ACCOUNT_KEY);
  if (!raw) return null;
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    typeof (parsed as Me).id === "string" &&
    typeof (parsed as Me).name === "string" &&
    typeof (parsed as Me).email === "string" &&
    typeof (parsed as Me).role === "string"
  ) {
    return parsed as Me;
  }
  throw new Error("Stored account metadata is corrupted.");
}

function writeLastAccount(account: Me | null): void {
  if (account === null) window.localStorage.removeItem(LAST_ACCOUNT_KEY);
  else window.localStorage.setItem(LAST_ACCOUNT_KEY, JSON.stringify(account));
}
function clearLastAccountIf(accountId: string): void {
  const raw = window.localStorage.getItem(LAST_ACCOUNT_KEY);
  if (!raw) return;
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch {
    return;
  }
  if (
    typeof stored === "object" &&
    stored !== null &&
    (stored as Me).id === accountId
  )
    window.localStorage.removeItem(LAST_ACCOUNT_KEY);
}

function readLocalLogout(): boolean {
  return window.localStorage.getItem(LOCAL_LOGOUT_KEY) === "1";
}

function writeLocalLogout(value: boolean): void {
  if (value) window.localStorage.setItem(LOCAL_LOGOUT_KEY, "1");
  else window.localStorage.removeItem(LOCAL_LOGOUT_KEY);
}

type SessionVerification =
  | { kind: "confirmed"; me: Me }
  | { kind: "revoked" }
  | { kind: "inconclusive" };

const ME_VERIFY_TIMEOUT_MS = 10_000;

interface AuthContextValue {
  me: Me | null;
  loading: boolean;
  /** True when the session was restored offline from the last account. */
  offline: boolean;
  /** Browser or session connectivity for screens that require live reads. */
  workspaceOffline: boolean;
  /** Visible session verification or sign-out error, if any. */
  sessionError: string;
  /** In-memory identity of this authenticated visit, not the account ID. */
  sessionEpoch: number;
  isCurrentSession: (epoch: number) => boolean;
  verifyingIdentity: boolean;
  /** Keep the current view mounted while a protected operation rechecks its session. */
  preservePageDuringVerification: boolean;
  identityConfirmed: boolean;
  canMutateSession: (epoch: number) => boolean;
  verifySession: () => Promise<SessionVerification>;
  revalidateLostSession: () => void;
  /** Sign in via Better Auth email provider, then load the profile. */
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const meRef = useRef<Me | null>(null);
  const setCurrentMe = useCallback((account: Me | null) => {
    meRef.current = account;
    setMe(account);
  }, []);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [disconnected, setDisconnected] = useState(() => !navigator.onLine);
  const [sessionError, setSessionError] = useState("");
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const epochRef = useRef(0);
  const endingSession = useRef(false);
  const [verifyingIdentity, setVerifyingIdentity] = useState(false);
  const [preservePageDuringVerification, setPreservePageDuringVerification] =
    useState(false);
  const [identityConfirmed, setIdentityConfirmed] = useState(false);
  const identityConfirmedRef = useRef(false);
  useLayoutEffect(() => {
    // Allocate here so StrictMode cannot desynchronize cache and auth epochs.
    const epoch = beginMemorySWRSession();
    epochRef.current = epoch;
    setSessionEpoch(epoch);
  }, []);
  const setIdentityConfidence = useCallback((confirmed: boolean) => {
    identityConfirmedRef.current = confirmed;
    setIdentityConfirmed(confirmed);
  }, []);
  const identityUnresolved = useRef(false);
  const verificationPending = useRef(false);
  const verifyAfterSignOut = useRef(false);
  const pendingOutgoingAccount = useRef<string | null>(null);
  const suppressPersistedCleanup = useRef(false);
  const finishVerification = useCallback(() => {
    identityUnresolved.current = false;
    verificationPending.current = false;
    setVerifyingIdentity(false);
    setPreservePageDuringVerification(false);
  }, []);
  const invalidateSession = useCallback(() => {
    const nextEpoch = beginMemorySWRSession();
    epochRef.current = nextEpoch;
    setSessionEpoch(nextEpoch);
  }, []);
  const isCurrentSession = useCallback((epoch: number) => {
    if (endingSession.current || epoch !== epochRef.current) return false;
    try {
      if (readLocalLogout()) return false;
      const currentAccountId = meRef.current?.id;
      return !currentAccountId || readLastAccount()?.id === currentAccountId;
    } catch {
      return false;
    }
  }, []);
  const canMutateSession = useCallback(
    (epoch: number) =>
      isCurrentSession(epoch) &&
      identityConfirmedRef.current &&
      !identityUnresolved.current &&
      !verificationPending.current &&
      navigator.onLine,
    [isCurrentSession],
  );
  const loadSeq = useRef(0);
  const identityGeneration = useRef(0);
  const verificationGeneration = useRef(0);
  const loadMeFlight = useRef<{
    generation: number;
    verificationGeneration: number;
    promise: Promise<SessionVerification>;
  } | null>(null);
  const advanceIdentityGeneration = useCallback(
    (rotateSession = true) => {
      identityGeneration.current += 1;
      loadSeq.current += 1;
      verificationGeneration.current += 1;
      loadMeFlight.current = null;
      verificationPending.current = false;
      setVerifyingIdentity(false);
      setPreservePageDuringVerification(false);
      setIdentityConfidence(false);
      if (rotateSession) invalidateSession();
    },
    [invalidateSession, setIdentityConfidence],
  );
  const handleLocalLogout = useCallback(() => {
    setIdentityConfidence(false);
    setCurrentMe(null);
    setOffline(false);
    setSessionError("");
    finishVerification();
  }, [finishVerification, setCurrentMe, setIdentityConfidence]);

  const loadMe = useCallback((): Promise<SessionVerification> => {
    if (endingSession.current) return Promise.resolve({ kind: "inconclusive" });
    const generation = identityGeneration.current;
    if (loadMeFlight.current?.generation === generation)
      return loadMeFlight.current.promise;

    const seq = ++loadSeq.current;
    const flightVerificationGeneration = ++verificationGeneration.current;
    const stale = () =>
      generation !== identityGeneration.current || seq !== loadSeq.current;
    const controller = new AbortController();
    const timeout = window.setTimeout(
      () => controller.abort(),
      ME_VERIFY_TIMEOUT_MS,
    );
    const request = (async (): Promise<SessionVerification> => {
      let accountAtStart = meRef.current?.id ?? null;
      try {
        accountAtStart ??= readLastAccount()?.id ?? null;
        const profile = await meApi.get(controller.signal);
        window.clearTimeout(timeout);
        if (stale()) return { kind: "inconclusive" };
        if (controller.signal.aborted) {
          ++loadSeq.current;
          setSessionError("Could not verify your session.");
          return { kind: "inconclusive" };
        }
        if (readLocalLogout()) {
          // The initiating tab owns persistent cleanup; this marker only
          // invalidates this tab's in-memory identity.
          suppressPersistedCleanup.current = true;
          pendingOutgoingAccount.current = null;
          advanceIdentityGeneration();
          handleLocalLogout();
          return { kind: "revoked" };
        }
        const persisted = readLastAccount();
        const previousAccountId = meRef.current?.id;
        const pendingAccountId = pendingOutgoingAccount.current;
        const outgoingAccountId =
          previousAccountId && previousAccountId !== profile.id
            ? previousAccountId
            : pendingAccountId && pendingAccountId !== profile.id
              ? pendingAccountId
              : !previousAccountId &&
                  !pendingAccountId &&
                  !suppressPersistedCleanup.current &&
                  accountAtStart !== profile.id &&
                  persisted?.id === accountAtStart
                ? accountAtStart
                : null;
        if (outgoingAccountId) {
          setIdentityConfidence(false);
          invalidateSession();
          setCurrentMe(null);
          setOffline(false);
          // Publish the confirmed identity before waiting on outgoing-account cleanup.
          writeLastAccount(profile);
          sendLogout(outgoingAccountId);
          await clearOfflineData(outgoingAccountId);
          if (stale()) return { kind: "inconclusive" };
        }
        setCurrentMe(profile);
        setIdentityConfidence(true);
        setOffline(false);
        setSessionError("");
        pendingOutgoingAccount.current = null;
        suppressPersistedCleanup.current = false;
        writeLastAccount(profile);
        finishVerification();
        return { kind: "confirmed", me: profile };
      } catch (err) {
        if (stale()) return { kind: "inconclusive" };
        if (controller.signal.aborted) {
          // A timed-out request is no longer allowed to acknowledge identity,
          // even if its adapter settles after the deadline.
          ++loadSeq.current;
          setSessionError("Could not verify your session.");
          return { kind: "inconclusive" };
        }
        if (err instanceof ApiError && err.status === 401) {
          if (readLocalLogout()) {
            suppressPersistedCleanup.current = true;
            pendingOutgoingAccount.current = null;
            advanceIdentityGeneration();
            handleLocalLogout();
            return { kind: "revoked" };
          }
          const persistedAccountId = readLastAccount()?.id;
          const currentAccountId = meRef.current?.id;
          const revokedAccountId =
            currentAccountId ??
            pendingOutgoingAccount.current ??
            (!suppressPersistedCleanup.current &&
            persistedAccountId === accountAtStart
              ? accountAtStart
              : null);
          setIdentityConfidence(false);
          invalidateSession();
          setCurrentMe(null);
          setOffline(false);
          if (revokedAccountId) {
            sendLogout(revokedAccountId);
            await clearOfflineData(revokedAccountId);
            if (stale()) return { kind: "inconclusive" };
            clearLastAccountIf(revokedAccountId);
            pendingOutgoingAccount.current = null;
          }
          setSessionError("");
          finishVerification();
          return { kind: "revoked" };
        }
        if (err instanceof ApiError && err.status === 0) {
          if (readLocalLogout()) {
            suppressPersistedCleanup.current = true;
            pendingOutgoingAccount.current = null;
            advanceIdentityGeneration();
            handleLocalLogout();
            return { kind: "revoked" };
          }
          if (identityUnresolved.current) {
            setIdentityConfidence(false);
            setSessionError("Could not verify your session.");
            return { kind: "inconclusive" };
          }
          // Network unreachable: restore the last authenticated account so
          // downloaded lessons remain readable offline — unless the user
          // explicitly logged out locally. A disconnected device cannot know
          // about remote revocation until it reconnects.
          const last = readLastAccount();
          if (last) {
            const outgoingAccountId =
              meRef.current?.id ?? pendingOutgoingAccount.current;
            if (outgoingAccountId && outgoingAccountId !== last.id) {
              setIdentityConfidence(false);
              invalidateSession();
              setCurrentMe(null);
              setOffline(false);
              sendLogout(outgoingAccountId);
              await clearOfflineData(outgoingAccountId);
              if (stale()) return { kind: "inconclusive" };
              pendingOutgoingAccount.current = null;
            }
            setIdentityConfidence(false);
            setCurrentMe(last);
            setOffline(true);
            setSessionError("");
            return { kind: "inconclusive" };
          }
          setCurrentMe(null);
          setIdentityConfidence(false);
          setOffline(false);
          setSessionError("");
          return { kind: "inconclusive" };
        }
        setSessionError(
          err instanceof Error
            ? `Session check failed: ${err.message}`
            : "Session check failed.",
        );
        // A transient error retains the current profile but never confirms it.
        return { kind: "inconclusive" };
      } finally {
        window.clearTimeout(timeout);
      }
    })();
    verificationPending.current = true;
    setVerifyingIdentity(true);
    loadMeFlight.current = {
      generation,
      verificationGeneration: flightVerificationGeneration,
      promise: request,
    };
    const finishFlight = () => {
      if (loadMeFlight.current?.promise === request) {
        loadMeFlight.current = null;
        verificationPending.current = false;
        setVerifyingIdentity(false);
        setPreservePageDuringVerification(false);
      }
    };
    void request.then(finishFlight, finishFlight);
    return request;
  }, [
    advanceIdentityGeneration,
    finishVerification,
    handleLocalLogout,
    invalidateSession,
    setCurrentMe,
    setIdentityConfidence,
  ]);

  const revalidateLostSession = useCallback(() => {
    if (endingSession.current || identityUnresolved.current) return;
    // Supersede the verification flight, not the learning workspace. A 401
    // from an operation pauses dispatch; only /api/me can revoke this identity.
    advanceIdentityGeneration(false);
    setPreservePageDuringVerification(true);
    identityUnresolved.current = true;
    verificationPending.current = true;
    setVerifyingIdentity(true);
    void loadMe();
  }, [advanceIdentityGeneration, loadMe]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === LOCAL_LOGOUT_KEY) {
        const markerPresent = readLocalLogout();
        if (event.newValue === "1") {
          suppressPersistedCleanup.current = true;
          pendingOutgoingAccount.current = null;
          if (!markerPresent) return;
          advanceIdentityGeneration();
          handleLocalLogout();
          return;
        }
        if (event.newValue !== null || markerPresent) return;
        suppressPersistedCleanup.current = true;
        pendingOutgoingAccount.current = null;
        advanceIdentityGeneration();
        handleLocalLogout();
        identityUnresolved.current = true;
        if (endingSession.current) verifyAfterSignOut.current = true;
        else if (navigator.onLine) void loadMe();
        return;
      }
      if (event.key !== LAST_ACCOUNT_KEY || event.oldValue === event.newValue)
        return;
      const currentAccountId = meRef.current?.id;
      const nextAccountId = readLastAccount()?.id;
      if (currentAccountId && currentAccountId === nextAccountId) return;
      if (event.newValue !== null && currentAccountId)
        pendingOutgoingAccount.current = currentAccountId;
      advanceIdentityGeneration();
      handleLocalLogout();
      if (readLocalLogout()) return;
      identityUnresolved.current = true;
      if (endingSession.current) verifyAfterSignOut.current = true;
      else if (navigator.onLine) void loadMe();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [advanceIdentityGeneration, handleLocalLogout, loadMe]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadMe();
      } catch (err) {
        if (!cancelled) {
          setSessionError(
            err instanceof Error ? err.message : "Failed to verify session.",
          );
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadMe]);

  const verifySession = useCallback((): Promise<SessionVerification> => {
    if (!navigator.onLine || endingSession.current)
      return Promise.resolve({ kind: "inconclusive" });
    const request = loadMe();
    const generation =
      loadMeFlight.current?.verificationGeneration ??
      verificationGeneration.current;
    return request.then((result): SessionVerification => {
      if (result.kind === "revoked") return result;
      if (generation !== verificationGeneration.current)
        return { kind: "inconclusive" };
      if (result.kind === "inconclusive") setIdentityConfidence(false);
      return result;
    });
  }, [loadMe, setIdentityConfidence]);

  // Revalidate the session on reconnect and on resume: while offline the
  // restored identity is provisional; the next successful /api/me confirms
  // it, and an authenticated 401 revokes it and clears private cache.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") verifySession();
    };
    // Do not change the reader's session mode on a live network event: its
    // loaded lesson remains usable in memory with online actions disabled.
    const onOffline = () => setDisconnected(true);
    const onOnline = () => {
      setDisconnected(false);
      verifySession();
    };
    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    window.addEventListener("pageshow", verifySession);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pageshow", verifySession);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [verifySession]);

  const signIn = useCallback(
    async (email: string, password: string) => {
      await authApi.signInEmail(email, password);
      advanceIdentityGeneration();
      pendingOutgoingAccount.current = null;
      suppressPersistedCleanup.current = true;
      // Voluntary sign-in lifts an explicit local logout.
      writeLocalLogout(false);
      const result = await verifySession();
      if (result.kind !== "confirmed")
        throw new Error("Could not verify your session.");
      navigate("/");
    },
    [advanceIdentityGeneration, verifySession],
  );

  const signOut = useCallback(async () => {
    if (endingSession.current) return;
    const signingOutId = meRef.current?.id;
    const ownsSharedSession =
      signingOutId !== undefined && isCurrentSession(epochRef.current);
    endingSession.current = true;
    advanceIdentityGeneration();
    finishVerification();
    setLoading(true);
    setSessionError("");
    const signOutGeneration = identityGeneration.current;
    let refusedMessage: string | undefined;
    let cleanupError: string | undefined;
    try {
      try {
        if (ownsSharedSession) await authApi.signOut();
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 0)) {
          refusedMessage =
            err instanceof Error
              ? `Sign-out failed: ${err.message}`
              : "Sign-out failed.";
          setSessionError(refusedMessage);
        }
      }
      if (!refusedMessage) {
        suppressPersistedCleanup.current = true;
        pendingOutgoingAccount.current = null;
        if (ownsSharedSession && readLastAccount()?.id === signingOutId)
          writeLocalLogout(true);
        if (signingOutId) {
          sendLogout(signingOutId);
          try {
            await clearOfflineData(signingOutId);
          } catch (err) {
            cleanupError =
              err instanceof Error
                ? `Failed to clear local session data: ${err.message}`
                : "Failed to clear local session data.";
          }
        }
        if (identityGeneration.current === signOutGeneration) {
          if (signingOutId) clearLastAccountIf(signingOutId);
          setCurrentMe(null);
          setOffline(false);
          navigate("/login");
        }
        if (cleanupError) setSessionError(cleanupError);
      }
    } finally {
      endingSession.current = false;
      setLoading(false);
    }
    const needsVerification =
      refusedMessage !== undefined || verifyAfterSignOut.current;
    verifyAfterSignOut.current = false;
    if (needsVerification) {
      const result = await verifySession();
      if (refusedMessage && result.kind === "confirmed")
        setSessionError(refusedMessage);
    }
  }, [
    advanceIdentityGeneration,
    finishVerification,
    isCurrentSession,
    setCurrentMe,
    verifySession,
  ]);

  const value = useMemo(
    () => ({
      me,
      loading,
      offline,
      workspaceOffline: offline || disconnected,
      sessionError,
      sessionEpoch,
      isCurrentSession,
      verifyingIdentity,
      preservePageDuringVerification,
      identityConfirmed,
      canMutateSession,
      verifySession,
      revalidateLostSession,
      signIn,
      signOut,
    }),
    [
      me,
      loading,
      offline,
      disconnected,
      sessionError,
      sessionEpoch,
      isCurrentSession,
      verifyingIdentity,
      preservePageDuringVerification,
      identityConfirmed,
      canMutateSession,
      verifySession,
      revalidateLostSession,
      signIn,
      signOut,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}

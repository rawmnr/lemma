import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ApiError, authApi, meApi } from "./api";
import { sendLogout } from "./inkBridge";
import { clearOfflineData } from "./offline";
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

function readLocalLogout(): boolean {
  return window.localStorage.getItem(LOCAL_LOGOUT_KEY) === "1";
}

function writeLocalLogout(value: boolean): void {
  if (value) window.localStorage.setItem(LOCAL_LOGOUT_KEY, "1");
  else window.localStorage.removeItem(LOCAL_LOGOUT_KEY);
}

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
  canMutateSession: (epoch: number) => boolean;
  verifySession: () => Promise<Me | null>;
  revalidateLostSession: () => void;
  /** Sign in via Better Auth email provider, then load the profile. */
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const [disconnected, setDisconnected] = useState(() => !navigator.onLine);
  const [sessionError, setSessionError] = useState("");
  const [sessionEpoch, setSessionEpoch] = useState(0);
  const epochRef = useRef(0);
  const endingSession = useRef(false);
  const [verifyingIdentity, setVerifyingIdentity] = useState(false);
  const identityUnresolved = useRef(false);
  const verificationPending = useRef(false);
  const finishVerification = useCallback(() => {
    identityUnresolved.current = false;
    verificationPending.current = false;
    setVerifyingIdentity(false);
  }, []);
  const invalidateSession = useCallback(() => {
    setSessionEpoch(++epochRef.current);
  }, []);
  const isCurrentSession = useCallback(
    (epoch: number) => !endingSession.current && epoch === epochRef.current,
    [],
  );
  const canMutateSession = useCallback(
    (epoch: number) =>
      isCurrentSession(epoch) &&
      !identityUnresolved.current &&
      !verificationPending.current &&
      navigator.onLine,
    [isCurrentSession],
  );
  const meRef = useRef<Me | null>(null);
  // Sign-out advances the sequence so an in-flight response cannot restore
  // the session after logout.
  const loadSeq = useRef(0);
  const loadMeFlight = useRef<Promise<Me | null> | null>(null);
  useEffect(() => {
    meRef.current = me;
  }, [me]);

  const loadMe = useCallback((): Promise<Me | null> => {
    if (endingSession.current) return Promise.resolve(meRef.current);
    if (loadMeFlight.current) return loadMeFlight.current;
    const request = (async (): Promise<Me | null> => {
      const seq = ++loadSeq.current;
      const stale = () => seq !== loadSeq.current;
      try {
        const profile = await meApi.get();
        if (stale()) return meRef.current;
        if (readLocalLogout()) {
          // Explicit local logout persists until a voluntary sign-in, even if
          // the server cookie is still valid.
          setMe(null);
          finishVerification();
          return null;
        }
        // Compare the persisted identity before replacing it: switching
        // accounts must drop the previous account's private cache first.
        const persisted = readLastAccount();
        if (persisted && persisted.id !== profile.id) {
          invalidateSession();
          setMe(null);
          await clearOfflineData();
          sendLogout(persisted.id); // account switch hides the previous account's local ink (P1.2-D1 v2 retains it durably in its scope)
          if (stale()) return meRef.current;
        }
        setMe(profile);
        setOffline(false);
        setSessionError("");
        writeLastAccount(profile);
        finishVerification();
        return profile;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          if (stale()) return meRef.current;
          // Revoked session: revalidation failed, drop private cached content
          // and the persisted identity so it cannot be restored offline.
          const revokedAccountId =
            readLastAccount()?.id ?? meRef.current?.id ?? null;
          invalidateSession();
          setMe(null);
          await clearOfflineData();
          sendLogout(revokedAccountId);
          if (stale()) return meRef.current;
          writeLastAccount(null);
          setMe(null);
          setSessionError("");
          finishVerification();
          return null;
        }
        if (err instanceof ApiError && err.status === 0) {
          if (stale()) return meRef.current;
          if (identityUnresolved.current) {
            setSessionError("Could not verify your session.");
            return meRef.current;
          }
          // Network unreachable: restore the last authenticated account so
          // downloaded lessons remain readable offline — unless the user
          // explicitly logged out locally. A disconnected device cannot know
          // about remote revocation until it reconnects.
          if (readLocalLogout()) {
            setMe(null);
            setSessionError("");
            return null;
          }
          const last = readLastAccount();
          if (last) {
            setMe(last);
            setOffline(true);
            setSessionError("");
            return last;
          }
          setMe(null);
          setSessionError("");
          return null;
        }
        if (!stale()) {
          setSessionError(
            err instanceof Error
              ? `Session check failed: ${err.message}`
              : "Session check failed.",
          );
        }
        // Transient error (e.g. a proxy error page): keep the current session
        // state; the next reconnect/resume revalidates again.
        return meRef.current;
      }
    })();
    loadMeFlight.current = request;
    void request.then(
      () => {
        if (loadMeFlight.current === request) loadMeFlight.current = null;
      },
      () => {
        if (loadMeFlight.current === request) loadMeFlight.current = null;
      },
    );
    return request;
  }, [finishVerification, invalidateSession]);

  const revalidateLostSession = useCallback(() => {
    if (endingSession.current || identityUnresolved.current) return;
    // An operation's 401 does not identify which account /api/me will report.
    // Pause dispatch synchronously without discarding in-memory recovery data.
    identityUnresolved.current = true;
    verificationPending.current = true;
    setVerifyingIdentity(true);
    void loadMe();
  }, [loadMe]);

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

  const verifySession = useCallback(() => {
    if (!navigator.onLine) return Promise.resolve(null);
    verificationPending.current = true;
    setVerifyingIdentity(true);
    return loadMe().finally(() => {
      if (!identityUnresolved.current) {
        verificationPending.current = false;
        setVerifyingIdentity(false);
      }
    });
  }, [loadMe]);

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
      // Voluntary sign-in lifts an explicit local logout.
      writeLocalLogout(false);
      await loadMe();
      navigate("/");
    },
    [loadMe],
  );

  const signOut = useCallback(async () => {
    if (endingSession.current) return;
    endingSession.current = true;
    ++loadSeq.current;
    loadMeFlight.current = null;
    invalidateSession();
    finishVerification();
    setLoading(true);
    setSessionError("");
    try {
      try {
        await authApi.signOut();
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 0)) {
          setSessionError(
            err instanceof Error
              ? `Sign-out failed: ${err.message}`
              : "Sign-out failed.",
          );
          return;
        }
        // A failed-network logout still clears the local identity.
      }
      const signingOutId = meRef.current?.id ?? readLastAccount()?.id ?? null;
      try {
        await clearOfflineData();
        sendLogout(signingOutId);
        writeLastAccount(null);
        writeLocalLogout(true);
      } catch (err) {
        setSessionError(
          err instanceof Error
            ? `Failed to clear local session data: ${err.message}`
            : "Failed to clear local session data.",
        );
        return;
      }
      setMe(null);
      setOffline(false);
      navigate("/login");
    } finally {
      endingSession.current = false;
      setLoading(false);
    }
  }, [finishVerification, invalidateSession]);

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

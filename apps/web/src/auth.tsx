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
  try {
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
    return null;
  } catch {
    return null;
  }
}

function writeLastAccount(account: Me | null): void {
  try {
    if (account === null) window.localStorage.removeItem(LAST_ACCOUNT_KEY);
    else window.localStorage.setItem(LAST_ACCOUNT_KEY, JSON.stringify(account));
  } catch {
    /* offline restore unavailable; online use is unaffected */
  }
}

function readLocalLogout(): boolean {
  try {
    return window.localStorage.getItem(LOCAL_LOGOUT_KEY) === "1";
  } catch {
    return false;
  }
}

function writeLocalLogout(value: boolean): void {
  try {
    if (value) window.localStorage.setItem(LOCAL_LOGOUT_KEY, "1");
    else window.localStorage.removeItem(LOCAL_LOGOUT_KEY);
  } catch {
    /* best effort */
  }
}

interface AuthContextValue {
  me: Me | null;
  loading: boolean;
  /** True when the session was restored offline from the last account. */
  offline: boolean;
  /** Sign in via Better Auth email provider, then load the profile. */
  signIn: (email: string, password: string) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const meRef = useRef<Me | null>(null);
  // Monotonic sequence so a stale concurrent loadMe response can never
  // overwrite the result of a newer one.
  const loadSeq = useRef(0);
  useEffect(() => {
    meRef.current = me;
  }, [me]);

  const loadMe = useCallback(async (): Promise<Me | null> => {
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    try {
      const profile = await meApi.get();
      if (stale()) return meRef.current;
      if (readLocalLogout()) {
        // Explicit local logout persists until a voluntary sign-in, even if
        // the server cookie is still valid.
        setMe(null);
        return null;
      }
      // Compare the persisted identity before replacing it: switching
      // accounts must drop the previous account's private cache first.
      const persisted = readLastAccount();
      if (persisted && persisted.id !== profile.id) {
        await clearOfflineData();
        sendLogout(persisted.id); // account switch hides the previous account's local ink (P1.2-D1 v2 retains it durably in its scope)
        if (stale()) return meRef.current;
      }
      setMe(profile);
      setOffline(false);
      writeLastAccount(profile);
      return profile;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        if (stale()) return meRef.current;
        // Revoked session: revalidation failed, drop private cached content
        // and the persisted identity so it cannot be restored offline.
        const revokedAccountId =
          readLastAccount()?.id ?? meRef.current?.id ?? null;
        await clearOfflineData();
        sendLogout(revokedAccountId);
        if (stale()) return meRef.current;
        writeLastAccount(null);
        setMe(null);
        return null;
      }
      if (err instanceof ApiError && err.status === 0) {
        if (stale()) return meRef.current;
        // Network unreachable: restore the last authenticated account so
        // downloaded lessons remain readable offline — unless the user
        // explicitly logged out locally. A disconnected device cannot know
        // about remote revocation until it reconnects.
        if (readLocalLogout()) {
          setMe(null);
          return null;
        }
        const last = readLastAccount();
        if (last) {
          setMe(last);
          setOffline(true);
          return last;
        }
        setMe(null);
        return null;
      }
      // Transient error (e.g. a proxy error page): keep the current session
      // state; the next reconnect/resume revalidates again.
      return meRef.current;
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await loadMe();
      } catch {
        /* keep null; caller sees login screen */
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadMe]);

  // Revalidate the session on reconnect and on resume: while offline the
  // restored identity is provisional; the next successful /api/me confirms
  // it, and an authenticated 401 revokes it and clears private cache.
  useEffect(() => {
    const revalidate = () => {
      if (typeof navigator === "undefined" || navigator.onLine) void loadMe();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") revalidate();
    };
    window.addEventListener("online", revalidate);
    window.addEventListener("pageshow", revalidate);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", revalidate);
      window.removeEventListener("pageshow", revalidate);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loadMe]);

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
    try {
      await authApi.signOut();
    } catch {
      // Offline logout: the server call fails, but local cleanup still runs
      // and the explicit local-logout marker prevents resurrection.
    }
    // Await private cache cleanup before leaving the authenticated shell.
    const signingOutId = meRef.current?.id ?? readLastAccount()?.id ?? null;
    await clearOfflineData();
    sendLogout(signingOutId); // explicit sign-out hides the scoped local ink (retained durably, never wiped)
    writeLastAccount(null);
    writeLocalLogout(true);
    setMe(null);
    setOffline(false);
    navigate("/login");
  }, []);

  const value = useMemo(
    () => ({ me, loading, offline, signIn, signOut }),
    [me, loading, offline, signIn, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}

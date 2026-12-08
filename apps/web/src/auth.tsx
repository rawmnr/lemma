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
import { clearOfflineData } from "./offline";
import { navigate } from "./router";
import type { Me } from "./types";

/**
 * Last signed-in account, recorded only after a successful authenticated
 * /api/me. It lets the app reopen downloaded lessons while offline; a 401
 * (revoked session) removes it together with all private cached content, and
 * a local (possibly offline) logout removes it too, so an offline cold start
 * cannot resurrect an account the user signed out of.
 */
const LAST_ACCOUNT_KEY = "lemma:last-account:v1";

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
  useEffect(() => {
    meRef.current = me;
  }, [me]);

  const loadMe = useCallback(async (): Promise<Me | null> => {
    try {
      const profile = await meApi.get();
      // Compare the persisted identity before replacing it: switching accounts
      // must drop the previous account's private cache first.
      const persisted = readLastAccount();
      if (persisted && persisted.id !== profile.id) {
        await clearOfflineData();
      }
      setMe(profile);
      setOffline(false);
      writeLastAccount(profile);
      return profile;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // Revoked session: revalidation failed, drop private cached content
        // and the persisted identity so it cannot be restored offline.
        await clearOfflineData();
        writeLastAccount(null);
        setMe(null);
        return null;
      }
      if (err instanceof ApiError && err.status === 0) {
        // Network unreachable: restore the last authenticated account so
        // downloaded lessons remain readable offline. A disconnected device
        // cannot know about remote revocation until it reconnects.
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
      // so the account is not resurrected on the next offline cold start.
    }
    // Await private cache cleanup before leaving the authenticated shell.
    await clearOfflineData();
    writeLastAccount(null);
    setMe(null);
    setOffline(false);
    navigate("/login");
  }, []);

  // Offline content is partitioned by account: clear private cached lessons on
  // logout and on account switch, awaiting cleanup before the marker changes.
  const lastAccountId = useRef<string | null>(null);
  useEffect(() => {
    const accountId = me?.id ?? null;
    const previous = lastAccountId.current;
    lastAccountId.current = accountId;
    if (previous !== null && previous !== accountId) {
      void (async () => {
        await clearOfflineData();
        writeLastAccount(me);
      })();
    }
  }, [me]);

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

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
 * (revoked session) removes it together with all private cached content.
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

  const loadMe = useCallback(async (): Promise<Me | null> => {
    try {
      const profile = await meApi.get();
      setMe(profile);
      setOffline(false);
      try {
        window.localStorage.setItem(LAST_ACCOUNT_KEY, JSON.stringify(profile));
      } catch {
        /* offline restore unavailable; online use is unaffected */
      }
      return profile;
    } catch (err) {
      setMe(null);
      if (err instanceof ApiError && err.status === 401) {
        // Revoked session: revalidation failed, drop private cached content.
        void clearOfflineData();
        try {
          window.localStorage.removeItem(LAST_ACCOUNT_KEY);
        } catch {
          /* ignore */
        }
        return null;
      }
      if (err instanceof ApiError && err.status === 0) {
        // Network unreachable: restore the last authenticated account so
        // downloaded lessons remain readable offline.
        const last = readLastAccount();
        if (last) {
          setMe(last);
          setOffline(true);
          return last;
        }
        return null;
      }
      throw err;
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
    } finally {
      setMe(null);
      setOffline(false);
      navigate("/login");
    }
  }, []);

  // Offline content is partitioned by account: clear private cached lessons on
  // logout and on account switch.
  const lastAccountId = useRef<string | null>(null);
  useEffect(() => {
    const accountId = me?.id ?? null;
    if (lastAccountId.current !== null && lastAccountId.current !== accountId) {
      void clearOfflineData();
      try {
        window.localStorage.removeItem(LAST_ACCOUNT_KEY);
      } catch {
        /* ignore */
      }
    }
    lastAccountId.current = accountId;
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

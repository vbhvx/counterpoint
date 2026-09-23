/** Signed-in user state for the web app (email accounts). The session is an HttpOnly cookie. */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, ApiError, feed, setKey } from "./api";

export interface UserInfo {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
  organization: string;
  role: string;
  language: string;
  timezone: string;
  theme: "system" | "light" | "dark";
  defaultMarket: string;
  notifyOrders: boolean;
  notifyProduct: boolean;
  workspaceName: string;
  region: string;
  environment: string;
  accountId: string | null;
  onboarding: { step: number; done: boolean };
  twoFactor: { totp: boolean; email: boolean };
  plan: "free" | "trader" | "desk";
  createdAt: string;
}

interface AuthCtx {
  loading: boolean;
  user: UserInfo | null;
  /** Replace the cached user (after login, profile edits, onboarding). */
  setUser(u: UserInfo | null): void;
  refresh(): Promise<void>;
  logout(): Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUserState] = useState<UserInfo | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      setUserState((await api<{ user: UserInfo }>("GET", "/v1/user")).user);
    } catch (e) {
      if (!(e instanceof ApiError) || e.status === 401) setUserState(null);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => void refresh(), [refresh]);

  useEffect(() => {
    feed.setSessionAuth(!!user?.accountId);
  }, [user?.accountId]);

  const value = useMemo<AuthCtx>(
    () => ({
      loading,
      user,
      setUser(u) {
        if (u) setKey(null); // the cookie session replaces any demo key kept in this browser
        setUserState(u);
      },
      refresh,
      async logout() {
        await api("POST", "/v1/auth/logout", {}).catch(() => undefined);
        setUserState(null);
        feed.reauth();
      },
    }),
    [loading, user, refresh],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error("AuthProvider missing");
  return c;
}

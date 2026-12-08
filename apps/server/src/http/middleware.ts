import type { Context, MiddlewareHandler } from "hono";
import type { Auth } from "../auth/auth.js";
import type { AppConfig } from "../config.js";
import { httpError } from "./errors.js";
import type { SessionUser } from "./env.js";

export function normalizeRole(
  role: string | null | undefined,
): "admin" | "learner" {
  return role === "admin" ? "admin" : "learner";
}

/**
 * Same-origin gate for state-changing LEMMA API requests. This P1.0 surface
 * has no cookie-authenticated non-browser client, so mutations require an
 * explicit trusted Origin rather than relying only on SameSite cookies.
 */
export function originGuard(c: Context, cfg: AppConfig): Response | null {
  const method = c.req.method;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS")
    return null;
  const origin = c.req.header("origin");
  if (!origin)
    return httpError(c, 403, "ORIGIN_REQUIRED", "Origin header is required.");
  const trusted = new Set(cfg.trustedOrigins.map((o) => o.replace(/\/$/, "")));
  if (!trusted.has(origin.replace(/\/$/, ""))) {
    return httpError(
      c,
      403,
      "ORIGIN_NOT_TRUSTED",
      "Request origin is not allowed.",
    );
  }
  return null;
}

export function makeRequireUser(
  auth: Auth,
  cfg: AppConfig,
): MiddlewareHandler<{ Variables: { user: SessionUser } }> {
  return async (c, next) => {
    const originFailure = originGuard(c, cfg);
    if (originFailure) return originFailure;
    let user: {
      id: string;
      name: string;
      email: string;
      role?: string | null | undefined;
      banned?: boolean | null | undefined;
      createdAt?: Date | string | null | undefined;
    } | null;
    try {
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      user = session?.user ?? null;
    } catch {
      user = null;
    }
    if (!user || !user.id) {
      return httpError(c, 401, "UNAUTHENTICATED", "Authentication required.");
    }
    const createdAt = user.createdAt;
    c.set("user", {
      id: user.id,
      name: user.name,
      email: user.email,
      role: normalizeRole(user.role),
      banned: user.banned === true,
      ...(createdAt != null ? { createdAt } : {}),
    });
    await next();
  };
}

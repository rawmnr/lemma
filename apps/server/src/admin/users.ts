import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import {
  accountCreateSchema,
  accountSummarySchema,
  passwordResetSchema,
} from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import type { AppEnv, AccountSummary } from "../http/env.js";
import {
  ApiError,
  httpError,
  parseBody,
  type HttpStatus,
} from "../http/errors.js";

const disableUserSchema = z
  .object({ reason: z.string().trim().max(200).optional() })
  .strict();

/**
 * Better Auth user records are library-owned responses; their shape is
 * structurally identical to this boundary type (see docs/p1-0-auth.md).
 * Public output is validated through the shared schema afterwards.
 */
interface BetterAuthUser {
  id: string;
  name: string;
  email: string;
  role?: string | null;
  banned?: boolean | null;
  createdAt?: Date | string | null;
}

export function toAccountSummary(user: BetterAuthUser): AccountSummary {
  return accountSummarySchema.parse({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role === "admin" ? "admin" : "learner",
    disabled: user.banned === true,
    createdAt: new Date(user.createdAt ?? Date.now()).toISOString(),
  });
}

function betterAuthError(c: Context, err: unknown): Response {
  const e = err as {
    status?: number;
    body?: { code?: string; message?: string };
    message?: string;
  };
  // Better Auth API errors carry 4xx/5xx statuses; narrow to our union.
  const status = (
    typeof e.status === "number" && e.status >= 400 && e.status < 600
      ? e.status
      : 500
  ) as HttpStatus;
  const rawCode = e.body?.code;
  const code =
    typeof rawCode === "string" && rawCode
      ? rawCode
      : status === 500
        ? "INTERNAL_ERROR"
        : "REQUEST_FAILED";
  return httpError(
    c,
    status,
    code,
    e.body?.message ?? e.message ?? "Request failed.",
  );
}

export function adminUsersApi(ctx: { auth: Auth }): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    try {
      const result = await ctx.auth.api.listUsers({
        query: { limit: "100" },
        headers: c.req.raw.headers,
      });
      return c.json(
        (result?.users ?? []).map((u) => toAccountSummary(u as BetterAuthUser)),
      );
    } catch (err) {
      return betterAuthError(c, err);
    }
  });

  app.post("/", async (c) => {
    const body = await parseBody(c, accountCreateSchema);
    if (!body.ok) return body.response;
    try {
      const result = (await ctx.auth.api.createUser({
        body: {
          email: body.value.email,
          password: body.value.password,
          name: body.value.name,
          // Better Auth's built-in role vocabulary is 'user' | 'admin'; the
          // learner role is stored as 'user' and normalized on output.
          role: body.value.role === "admin" ? "admin" : "user",
        },
        headers: c.req.raw.headers,
      })) as unknown;
      const user =
        result && typeof result === "object" && "user" in result
          ? result.user
          : undefined;
      if (!user || typeof user !== "object") {
        throw new ApiError(
          500,
          "INTERNAL_ERROR",
          "Provider returned no user record.",
        );
      }
      return c.json(toAccountSummary(user as BetterAuthUser), 201);
    } catch (err) {
      return betterAuthError(c, err);
    }
  });

  app.post("/:id/disable", async (c) => {
    const body = await parseBody(c, disableUserSchema);
    if (!body.ok) return body.response;
    try {
      await ctx.auth.api.banUser({
        body: {
          userId: c.req.param("id"),
          banReason: body.value.reason ?? "disabled by admin",
        },
        headers: c.req.raw.headers,
      });
      return c.json({ ok: true });
    } catch (err) {
      return betterAuthError(c, err);
    }
  });

  app.post("/:id/reset-password", async (c) => {
    const body = await parseBody(c, passwordResetSchema);
    if (!body.ok) return body.response;
    try {
      await ctx.auth.api.setUserPassword({
        body: { userId: c.req.param("id"), newPassword: body.value.password },
        headers: c.req.raw.headers,
      });
      return c.json({ ok: true });
    } catch (err) {
      return betterAuthError(c, err);
    }
  });

  return app;
}

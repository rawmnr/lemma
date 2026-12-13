import { Hono } from "hono";
import { and, eq, sql } from "drizzle-orm";
import { hashPassword } from "better-auth/crypto";
import { z } from "zod";
import {
  accountCreateSchema,
  accountSummarySchema,
  passwordResetSchema,
} from "@lemma/contracts";
import type { Auth } from "../auth/auth.js";
import { provisionAccount } from "../auth/provisioning.js";
import { account, session, user } from "../db/auth-schema.js";
import type { AppDb } from "../db/pool.js";
import type { AppEnv, AccountSummary } from "../http/env.js";
import { ApiError, httpError, parseBody } from "../http/errors.js";

const disableUserSchema = z
  .object({ reason: z.string().trim().max(200).optional() })
  .strict();

interface AuthUser {
  id: string;
  name: string;
  email: string;
  role?: string | null;
  banned?: boolean | null;
  createdAt: Date | string;
}

export function toAccountSummary(user: AuthUser): AccountSummary {
  const created = new Date(user.createdAt);
  if (Number.isNaN(created.getTime())) {
    throw new ApiError(500, "INTERNAL_ERROR", "Invalid account timestamp.");
  }
  return accountSummarySchema.parse({
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role === "admin" ? "admin" : "learner",
    disabled: user.banned === true,
    createdAt: created.toISOString(),
  });
}

export function adminUsersApi(ctx: {
  auth: Auth;
  db: AppDb;
  baseUrl: string;
}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/", async (c) => {
    const rows = await ctx.db.select().from(user).orderBy(user.createdAt);
    return c.json(rows.map(toAccountSummary));
  });

  app.post("/", async (c) => {
    const body = await parseBody(c, accountCreateSchema);
    if (!body.ok) return body.response;
    const id = await provisionAccount(ctx.db, body.value);
    const [created] = await ctx.db
      .select()
      .from(user)
      .where(eq(user.id, id))
      .limit(1);
    if (!created)
      throw new ApiError(500, "INTERNAL_ERROR", "Account creation failed.");
    return c.json(toAccountSummary(created), 201);
  });

  app.post("/:id/disable", async (c) => {
    const id = c.req.param("id");
    const actorId = c.get("user").id;
    const body = await parseBody(c, disableUserSchema);
    if (!body.ok) return body.response;
    if (id === actorId)
      return httpError(
        c,
        409,
        "SELF_DISABLE_FORBIDDEN",
        "You cannot disable your own administrator account.",
      );
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1279618381, 1)`);
      const [actor] = await tx
        .select({ id: user.id })
        .from(user)
        .where(
          and(
            eq(user.id, actorId),
            eq(user.role, "admin"),
            eq(user.banned, false),
          ),
        )
        .for("update")
        .limit(1);
      if (!actor)
        throw new ApiError(
          403,
          "FORBIDDEN",
          "Administrator account is disabled.",
        );
      const [target] = await tx
        .select()
        .from(user)
        .where(eq(user.id, id))
        .for("update")
        .limit(1);
      if (!target) throw new ApiError(404, "NOT_FOUND", "Account not found.");
      if (target.role === "admin" && !target.banned) {
        const activeAdmins = await tx
          .select({ id: user.id })
          .from(user)
          .where(and(eq(user.role, "admin"), eq(user.banned, false)));
        if (activeAdmins.length <= 1)
          throw new ApiError(
            409,
            "LAST_ADMIN",
            "The last active administrator cannot be disabled.",
          );
      }
      await tx
        .update(user)
        .set({
          banned: true,
          banReason: body.value.reason || "disabled by administrator",
          updatedAt: new Date(),
        })
        .where(eq(user.id, id));
      await tx.delete(session).where(eq(session.userId, id));
      await tx.execute(sql`
          INSERT INTO app.account_audit (actor_id, target_id, action)
          VALUES (${actorId}, ${id}, 'disabled')
        `);
    });
    return c.json({ ok: true });
  });

  app.post("/:id/reset-password", async (c) => {
    const body = await parseBody(c, passwordResetSchema);
    if (!body.ok) return body.response;
    const actor = c.get("user");
    const id = c.req.param("id");
    if (id === actor.id)
      return httpError(
        c,
        409,
        "SELF_RESET_FORBIDDEN",
        "Use the signed-in password change flow for your own account.",
      );
    const requestHeaders = new Headers({
      "content-type": "application/json",
    });
    for (const name of [
      "cookie",
      "origin",
      "x-forwarded-for",
      "x-real-ip",
      "user-agent",
      "sec-fetch-site",
    ]) {
      const value = c.req.header(name);
      if (value) requestHeaders.set(name, value);
    }
    const verifyResponse = await ctx.auth.handler(
      new Request(new URL("/api/auth/verify-password", ctx.baseUrl), {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({ password: body.value.currentPassword }),
      }),
    );
    if (verifyResponse.status === 429)
      return httpError(
        c,
        429,
        "RATE_LIMITED",
        "Too many password confirmation attempts. Try again later.",
      );
    if (!verifyResponse.ok)
      return httpError(
        c,
        403,
        "REAUTHENTICATION_REQUIRED",
        "Password confirmation failed or your session needs sign-in again.",
      );
    const passwordHash = await hashPassword(body.value.password);
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1279618381, 1)`);
      const [activeActor] = await tx
        .select({ id: user.id })
        .from(user)
        .where(
          and(
            eq(user.id, actor.id),
            eq(user.role, "admin"),
            eq(user.banned, false),
          ),
        )
        .for("update")
        .limit(1);
      if (!activeActor)
        throw new ApiError(
          403,
          "FORBIDDEN",
          "Administrator account is disabled.",
        );
      const [target] = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, id))
        .for("update")
        .limit(1);
      if (!target) throw new ApiError(404, "NOT_FOUND", "Account not found.");
      const [credential] = await tx
        .select({ id: account.id })
        .from(account)
        .where(
          and(eq(account.userId, id), eq(account.providerId, "credential")),
        )
        .limit(1);
      if (!credential)
        throw new ApiError(
          409,
          "CREDENTIAL_NOT_FOUND",
          "Local password credential not found.",
        );
      const now = new Date();
      await tx
        .update(account)
        .set({ password: passwordHash, updatedAt: now })
        .where(eq(account.id, credential.id));
      await tx.update(user).set({ updatedAt: now }).where(eq(user.id, id));
      await tx.delete(session).where(eq(session.userId, id));
      await tx.execute(sql`
        INSERT INTO app.account_audit (actor_id, target_id, action)
        VALUES (${actor.id}, ${id}, 'password_reset')
      `);
    });
    return c.json({ ok: true });
  });

  return app;
}

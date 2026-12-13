import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { eq, sql } from "drizzle-orm";
import { account, user } from "../db/auth-schema.js";
import type { AppDb } from "../db/pool.js";
import { ApiError, isPgUniqueViolation } from "../http/errors.js";

export interface ProvisionAccountInput {
  name: string;
  email: string;
  password: string;
  role: "admin" | "learner";
}

/**
 * Atomically provisions a local account. The advisory lock makes the initial
 * admin check safe across concurrent CLI invocations and pooled connections.
 */
export async function provisionAccount(
  db: AppDb,
  input: ProvisionAccountInput,
): Promise<string> {
  const passwordHash = await hashPassword(input.password);
  return db.transaction(async (tx) => {
    if (input.role === "admin") {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(1279618381, 1)`);
      const admins = await tx
        .select({ id: user.id })
        .from(user)
        .where(eq(user.role, "admin"))
        .limit(1);
      if (admins[0]) {
        throw new ApiError(
          409,
          "ADMIN_EXISTS",
          "Initial administrator already exists.",
        );
      }
    }

    const existing = await tx
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, input.email))
      .limit(1);
    if (existing[0]) {
      throw new ApiError(
        409,
        "ACCOUNT_EXISTS",
        `A user with email ${input.email} already exists (use enable-user/reset-password, or disable and re-create).`,
      );
    }

    const id = randomUUID();
    const now = new Date();
    try {
      await tx.insert(user).values({
        id,
        name: input.name,
        email: input.email,
        emailVerified: input.role === "admin",
        role: input.role,
        banned: false,
        createdAt: now,
        updatedAt: now,
      });
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ApiError(
          409,
          "ACCOUNT_EXISTS",
          `A user with email ${input.email} already exists.`,
        );
      }
      throw err;
    }
    await tx.insert(account).values({
      id: randomUUID(),
      accountId: id,
      providerId: "credential",
      userId: id,
      password: passwordHash,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  });
}

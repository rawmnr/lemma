import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { APIError } from "better-auth";
import { hashPassword } from "better-auth/crypto";
import { and, eq, sql } from "drizzle-orm";
import { provisionAccount } from "../auth/provisioning.js";
import { createAuth } from "../auth/auth.js";
import { loadConfig } from "../config.js";
import { account, session, user } from "../db/auth-schema.js";
import { createDb, createPool } from "../db/pool.js";

/**
 * First-run admin bootstrap and account management (no public setup route).
 *
 * Better Auth owns password hashing and session token issuance. Administrative
 * account mutations revoke sessions and write their audit event transactionally.
 *
 * Usage: node dist/cli/admin-cli.js <command> [--email=.. --password-file=.. --id=..]
 * Passwords are read from a protected file, never command-line arguments.
 *   create-admin | create-user | list-users | disable-user | enable-user |
 *   reset-password | verify-login
 */

interface CliArgs {
  command: string;
  opts: Record<string, string>;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const command = argv[0] ?? "";
  const opts: Record<string, string> = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || !arg.startsWith("--")) continue;
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      opts[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
    } else {
      opts[arg.slice(2)] = argv[i + 1] ?? "";
      i++;
    }
  }
  return { command, opts };
}

function requireOpt(
  opts: Record<string, string>,
  name: string,
  command: string,
): string {
  const value = opts[name];
  if (!value) {
    throw new Error(`Missing --${name} for ${command}.`);
  }
  return value;
}
function requirePassword(
  opts: Record<string, string>,
  command: string,
): string {
  if (opts["password"] !== undefined) {
    throw new Error(
      "Do not pass passwords on the command line; use --password-file.",
    );
  }
  const file = requireOpt(opts, "password-file", command);
  let password: string;
  try {
    password = readFileSync(file, "utf8").replace(/\r?\n$/, "");
  } catch (err) {
    throw new Error(
      `Could not read --password-file: ${(err as Error).message}`,
      {
        cause: err,
      },
    );
  }
  if (!password) throw new Error("Password file is empty.");
  return password;
}

async function findUserId(
  db: Awaited<ReturnType<typeof createDb>>,
  opts: Record<string, string>,
): Promise<string> {
  if (opts["id"]) return opts["id"];
  const email = requireOpt(opts, "email", "user operation");
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, email))
    .limit(1);
  if (!rows[0]) throw new Error(`No user with email ${email}.`);
  return rows[0].id;
}

async function verifySignIn(
  auth: ReturnType<typeof createAuth>,
  email: string,
  password: string,
): Promise<boolean> {
  try {
    const result = await auth.api.signInEmail({
      body: { email, password },
      headers: new Headers(),
    });
    return result?.user?.id != null;
  } catch (err) {
    if (
      err instanceof APIError &&
      (err.statusCode === 401 || err.statusCode === 403)
    ) {
      return false;
    }
    throw err;
  }
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const pool = createPool(cfg.databaseUrl, "lemma-cli");
  try {
    const db = createDb(pool);
    const auth = createAuth(db, cfg);
    const { command, opts } = parseArgs(process.argv.slice(2));

    if (command === "create-admin" || command === "create-user") {
      const email = requireOpt(opts, "email", command).trim().toLowerCase();
      const password = requirePassword(opts, command);
      const name = (opts["name"] ?? email).trim();
      if (password.length < 12 || password.length > 128)
        throw new Error("Password must be 12-128 characters.");
      const role =
        command === "create-admin" ? ("admin" as const) : ("learner" as const);
      const id = await provisionAccount(db, {
        name,
        email,
        password,
        role,
      });
      if (!(await verifySignIn(auth, email, password))) {
        await db.delete(user).where(eq(user.id, id));
        throw new Error(
          "Self-verification sign-in failed: the stored credential hash did not authenticate. Nothing was created.",
        );
      }
      console.log(JSON.stringify({ id, email, role, created: true }));
      return;
    }

    if (command === "list-users") {
      const rows = await db
        .select({
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          banned: user.banned,
          createdAt: user.createdAt,
        })
        .from(user)
        .orderBy(user.createdAt);
      console.log(JSON.stringify(rows, null, 2));
      return;
    }

    if (command === "disable-user" || command === "enable-user") {
      const id = await findUserId(db, opts);
      const banned = command === "disable-user";
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(1279618381, 1)`);
        const [target] = await tx
          .select()
          .from(user)
          .where(eq(user.id, id))
          .for("update")
          .limit(1);
        if (!target) throw new Error("No such user.");
        if (banned && target.role === "admin" && !target.banned) {
          const admins = await tx
            .select({ id: user.id })
            .from(user)
            .where(and(eq(user.role, "admin"), eq(user.banned, false)));
          if (admins.length <= 1)
            throw new Error("Cannot disable the last active administrator.");
        }
        await tx
          .update(user)
          .set({
            banned,
            banReason: banned ? (opts["reason"] ?? "disabled by admin") : null,
            updatedAt: new Date(),
          })
          .where(eq(user.id, id));
        await tx.delete(session).where(eq(session.userId, id));
        await tx.execute(sql`
          INSERT INTO app.account_audit (actor_id, target_id, action)
          VALUES (NULL, ${id}, ${banned ? "disabled" : "enabled"})
        `);
      });
      console.log(JSON.stringify({ id, disabled: banned }));
      return;
    }

    if (command === "reset-password") {
      const id = await findUserId(db, opts);
      const password = requirePassword(opts, command);
      if (password.length < 12 || password.length > 128)
        throw new Error("Password must be 12-128 characters.");
      const newHash = await hashPassword(password);
      await db.transaction(async (tx) => {
        const [target] = await tx
          .select({ id: user.id })
          .from(user)
          .where(eq(user.id, id))
          .for("update")
          .limit(1);
        if (!target) throw new Error("No such user.");
        const [credential] = await tx
          .select({ id: account.id })
          .from(account)
          .where(
            and(eq(account.userId, id), eq(account.providerId, "credential")),
          )
          .limit(1);
        const now = new Date();
        if (credential) {
          await tx
            .update(account)
            .set({ password: newHash, updatedAt: now })
            .where(eq(account.id, credential.id));
        } else {
          await tx.insert(account).values({
            id: randomUUID(),
            accountId: id,
            providerId: "credential",
            userId: id,
            password: newHash,
            createdAt: now,
            updatedAt: now,
          });
        }
        await tx.update(user).set({ updatedAt: now }).where(eq(user.id, id));
        await tx.delete(session).where(eq(session.userId, id));
        await tx.execute(sql`
          INSERT INTO app.account_audit (actor_id, target_id, action)
          VALUES (NULL, ${id}, 'password_reset')
        `);
      });
      console.log(JSON.stringify({ id, reset: true, sessionsRevoked: true }));
      return;
    }

    if (command === "verify-login") {
      const email = requireOpt(opts, "email", command);
      const password = requirePassword(opts, command);
      console.log(
        JSON.stringify({
          email,
          ok: await verifySignIn(auth, email, password),
        }),
      );
      return;
    }

    throw new Error(
      `Unknown command '${command}'. Commands: create-admin, create-user, list-users, disable-user, enable-user, reset-password, verify-login.`,
    );
  } finally {
    await pool.end();
  }
}

if (
  process.argv[1] &&
  import.meta.url ===
    new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href
) {
  main().catch((err) => {
    // Intentional CLI errors (missing options, verification failures) carry
    // safe operator messages; driver/network failures (which expose a
    // driver/sqlstate `code`) log a class only.
    const isDriverError = err instanceof Error && "code" in err;
    console.error(
      isDriverError
        ? `[cli] failed (${err.name})`
        : err instanceof Error
          ? err.message
          : String(err),
    );
    process.exit(1);
  });
}

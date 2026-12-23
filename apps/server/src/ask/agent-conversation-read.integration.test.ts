import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import type { Pool } from "pg";
import { createDb, createPool } from "../db/pool.js";
import {
  agentReadConversationResultSchema,
  MAX_AGENT_READ_RESULT_BYTES,
} from "@lemma/contracts";
import {
  listOwnedTutorConversations,
  listMarkedAskBlockIds,
  readCommittedTutorMessages,
  type AskRepo,
} from "./ask-service.js";

/**
 * D2-A owner-wide and bounded reads of committed tutor conversation data.
 * The suite seeds committed conversations, runs and messages directly as the
 * superuser (FORCE RLS is owner-scoped but superusers bypass it), then
 * drives the transport-free read functions through the app-role pool with a
 * per-transaction principal, exactly as the parent's routes will.
 */

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations",
);

const superUrl = process.env["TEST_DATABASE_URL"];

function connString(
  url: URL,
  database: string,
  user?: string,
  password?: string,
): string {
  const u = new URL(url.toString());
  u.pathname = `/${database}`;
  if (user !== undefined) u.username = encodeURIComponent(user);
  if (password !== undefined) u.password = encodeURIComponent(password);
  return u.toString();
}

const T0 = "2026-01-01 00:00:00.000000+00";

const OVERSIZED_ANSWER = "漢".repeat(12_000);

describe.skipIf(!superUrl)(
  "D2-A owner-wide and bounded reads of tutor conversations",
  () => {
    const suffix = randomUUID().slice(0, 8);
    const dbName = `lemma_acr_${suffix}`;
    const roles = {
      migrator: `lemma_acr_migrator_${suffix}`,
      app: `lemma_acr_app_${suffix}`,
      pgboss: `lemma_acr_pgboss_${suffix}`,
    };
    const passwords = {
      migrator: randomBytes(16).toString("hex"),
      app: randomBytes(16).toString("hex"),
      pgboss: randomBytes(16).toString("hex"),
    };

    let superClient: Client;
    let superDb: Client;
    let appPool: Pool;
    let repo: AskRepo;

    const ownerId = () => `learner-${randomUUID().slice(0, 8)}`;
    const principalOf = (id: string) => ({ id, role: "learner" as const });
    const seedUser = (id: string) =>
      superDb.query(
        `INSERT INTO public."user" (id, name, email, email_verified, role, banned, created_at, updated_at)
         VALUES ($1, 'Learner', $2, true, 'user', false, now(), now())`,
        [id, `${id}@lemma.test`],
      );

    interface SeededDocument {
      id: string;
      revisionId: string;
      blockId: string;
    }

    const seedDocument = async (
      owner: string,
      title: string,
      createdAt: string = T0,
    ): Promise<SeededDocument> => {
      const id = randomUUID();
      const revisionId = randomUUID();
      const blockId = randomUUID();
      await superDb.query(
        `INSERT INTO app.agent_runs (id, owner_id, run_type, status, idempotency_key, request, created_at)
         VALUES ($1, $2, 'document_generation', 'succeeded', $3, $4::jsonb, $5::timestamptz)`,
        [
          id,
          owner,
          randomUUID(),
          { idempotencyKey: randomUUID(), prompt: "seed" },
          createdAt,
        ],
      );
      await superDb.query(
        `INSERT INTO app.documents (id, owner_id, draft_ast, created_at)
         VALUES ($1, $2, NULL, $3::timestamptz)`,
        [id, owner, createdAt],
      );
      await superDb.query(
        `INSERT INTO app.document_revisions (id, document_id, owner_id, ast, published_at)
         VALUES ($1, $2, $3, $4::jsonb, $5::timestamptz)`,
        [
          revisionId,
          id,
          owner,
          { version: 1, title, summary: "summary", blocks: [] },
          createdAt,
        ],
      );
      return { id, revisionId, blockId };
    };

    const seedConversation = async (
      owner: string,
      document: SeededDocument,
      createdAt: string,
    ): Promise<string> => {
      const id = randomUUID();
      await superDb.query(
        `INSERT INTO app.tutor_conversations
           (id, owner_id, document_id, revision_id, block_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $6::timestamptz)`,
        [
          id,
          owner,
          document.id,
          document.revisionId,
          document.blockId,
          createdAt,
        ],
      );
      return id;
    };

    /** P2.0-E: seeds a global conversation (kind='global', intent, no anchors). */
    const seedGlobalConversation = async (
      owner: string,
      intent: "onboarding" | "learning",
      createdAt: string,
    ): Promise<string> => {
      const id = randomUUID();
      await superDb.query(
        `INSERT INTO app.tutor_conversations
           (id, owner_id, kind, intent, created_at, updated_at)
         VALUES ($1, $2, 'global', $3, $4::timestamptz, $4::timestamptz)`,
        [id, owner, intent, createdAt],
      );
      return id;
    };

    /** Seeds one committed global turn (anchor-less request shape). */
    const seedGlobalTurn = async (
      owner: string,
      conversationId: string,
      turn: Omit<SeededTurn, "answerInConversation"> & {
        answerInConversation?: string;
      },
    ): Promise<void> => {
      const questionAt = turn.questionAt ?? T0;
      const answerAt = turn.answerAt ?? questionAt;
      await superDb.query(
        `INSERT INTO app.agent_runs
           (id, owner_id, run_type, status, idempotency_key, request,
            output, error_code, created_at, finished_at)
         VALUES ($1, $2, 'contextual_ask', $3, $4, $5::jsonb,
                 $6::jsonb, $7, $8::timestamptz, $9::timestamptz)`,
        [
          turn.runId,
          owner,
          turn.status,
          randomUUID(),
          {
            runType: "contextual_ask",
            idempotencyKey: randomUUID(),
            conversationId,
            intent: "learning",
            question: turn.question,
          },
          turn.status === "succeeded"
            ? { text: turn.answer ?? "answer" }
            : null,
          turn.errorCode ?? null,
          questionAt,
          answerAt,
        ],
      );
      await superDb.query(
        `INSERT INTO app.tutor_messages
           (conversation_id, owner_id, run_id, role, text, created_at)
         VALUES ($1, $2, $3, 'question', $4, $5::timestamptz)`,
        [conversationId, owner, turn.runId, turn.question, questionAt],
      );
      if (turn.answer !== undefined) {
        await superDb.query(
          `INSERT INTO app.tutor_messages
             (conversation_id, owner_id, run_id, role, text, created_at)
           VALUES ($1, $2, $3, 'answer', $4, $5::timestamptz)`,
          [
            turn.answerInConversation ?? conversationId,
            owner,
            turn.runId,
            turn.answer,
            answerAt,
          ],
        );
      }
    };

    interface SeededTurn {
      runId: string;
      question: string;
      status: string;
      errorCode?: string | null;
      answer?: string;
      answerInConversation?: string;
      questionAt?: string;
      answerAt?: string;
    }

    const seedTurn = async (
      owner: string,
      conversationId: string,
      document: SeededDocument,
      turn: SeededTurn,
    ): Promise<void> => {
      const questionAt = turn.questionAt ?? T0;
      const answerAt = turn.answerAt ?? questionAt;
      await superDb.query(
        `INSERT INTO app.agent_runs
           (id, owner_id, run_type, status, idempotency_key, request,
            output, error_code, created_at, finished_at)
         VALUES ($1, $2, 'contextual_ask', $3, $4, $5::jsonb,
                 $6::jsonb, $7, $8::timestamptz, $9::timestamptz)`,
        [
          turn.runId,
          owner,
          turn.status,
          randomUUID(),
          {
            runType: "contextual_ask",
            documentId: document.id,
            revisionId: document.revisionId,
            blockId: document.blockId,
            question: turn.question,
            conversationId,
          },
          turn.status === "succeeded"
            ? { text: turn.answer ?? "answer" }
            : null,
          turn.errorCode ?? null,
          questionAt,
          answerAt,
        ],
      );
      await superDb.query(
        `INSERT INTO app.tutor_messages
           (conversation_id, owner_id, run_id, role, text, created_at)
         VALUES ($1, $2, $3, 'question', $4, $5::timestamptz)`,
        [conversationId, owner, turn.runId, turn.question, questionAt],
      );
      if (turn.answer !== undefined) {
        await superDb.query(
          `INSERT INTO app.tutor_messages
             (conversation_id, owner_id, run_id, role, text, created_at)
           VALUES ($1, $2, $3, 'answer', $4, $5::timestamptz)`,
          [
            turn.answerInConversation ?? conversationId,
            owner,
            turn.runId,
            turn.answer,
            answerAt,
          ],
        );
      }
    };

    beforeAll(async () => {
      superClient = new Client({ connectionString: superUrl });
      await superClient.connect();
      const parsed = new URL(superUrl!);
      await superClient.query(`CREATE DATABASE ${dbName}`);
      const migratorUrl = connString(
        parsed,
        dbName,
        roles.migrator,
        passwords.migrator,
      );
      const appUrl = connString(parsed, dbName, roles.app, passwords.app);
      for (const [key, value] of Object.entries(roles)) {
        await superClient.query(
          `CREATE ROLE ${value} LOGIN PASSWORD '${passwords[key as keyof typeof passwords]}'`,
        );
      }
      await superClient.query(
        `GRANT CREATE ON DATABASE ${dbName} TO ${roles.migrator}`,
      );
      await superClient.query(
        `GRANT CONNECT ON DATABASE ${dbName} TO ${roles.migrator}, ${roles.app}, ${roles.pgboss}`,
      );
      await superClient.query(
        `GRANT CREATE ON DATABASE ${dbName} TO ${roles.pgboss}`,
      );
      await superClient.query(
        `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lemma_app') THEN BEGIN CREATE ROLE lemma_app; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END; END IF; END $$`,
      );
      const adminDb = new Client({
        connectionString: connString(parsed, dbName),
      });
      await adminDb.connect();
      await adminDb.query(
        `GRANT USAGE, CREATE ON SCHEMA public TO ${roles.migrator}`,
      );
      await adminDb.end();

      const substitute = (sqlText: string) =>
        sqlText
          .replaceAll("lemma_migrator", roles.migrator)
          .replaceAll("lemma_app", roles.app)
          .replaceAll("lemma_pgboss", roles.pgboss);
      for (const file of [
        "0001_platform.sql",
        "0002_auth.sql",
        "0003_account_lifecycle.sql",
        "0004_lifecycle.sql",
        "0005_provider_keyless.sql",
        "0006_reconcile_pending.sql",
        "0007_documents.sql",
        "0008_ask.sql",
        "0009_tutor_conversations.sql",
        "0020_onboarding.sql",
        "0022_tutor_conversation_retention.sql",
      ]) {
        const migrator = new Client({ connectionString: migratorUrl });
        await migrator.connect();
        try {
          await migrator.query(
            substitute(readFileSync(join(MIGRATIONS_DIR, file), "utf8")),
          );
        } finally {
          await migrator.end();
        }
      }

      superDb = new Client({ connectionString: connString(parsed, dbName) });
      await superDb.connect();
      appPool = createPool(appUrl, "lemma-test-acr-app");
      repo = { db: createDb(appPool) };
    });

    afterAll(async () => {
      await appPool?.end().catch(() => undefined);
      await superDb?.end().catch(() => undefined);
      try {
        await superClient.query(
          `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`,
        );
        for (const role of Object.values(roles)) {
          await superClient.query(`DROP ROLE IF EXISTS ${role}`);
        }
      } finally {
        await superClient.end().catch(() => undefined);
      }
    });

    describe("discovery", () => {
      it("lists only the principal's conversations newest first with published titles", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc1 = await seedDocument(owner, "Energy conservation");
        const doc2 = await seedDocument(
          owner,
          "Momentum",
          "2026-01-02 00:00:00.000000+00",
        );
        const other = ownerId();
        await seedUser(other);
        const doc3 = await seedDocument(
          other,
          "Other owner",
          "2026-01-04 00:00:00.000000+00",
        );
        const conv1 = await seedConversation(owner, doc1, T0);
        const conv2 = await seedConversation(
          owner,
          doc2,
          "2026-01-02 00:00:00.000000+00",
        );
        await seedConversation(other, doc3, "2026-01-04 00:00:00.000000+00");

        const result = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 20 },
        );
        expect(result.conversations.map((c) => c.id)).toEqual([conv2, conv1]);
        expect(result.next).toBeNull();
        expect(result.conversations[0]!.documentTitle).toBe("Momentum");
        expect(result.conversations[1]!.documentTitle).toBe(
          "Energy conservation",
        );
        expect(result.conversations.every((c) => c.state === "active")).toBe(
          true,
        );
      });

      it("continues after a byte-budget cut on the last fetched conversation", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const document = await seedDocument(owner, "漢".repeat(200));
        const ids: string[] = [];
        for (let index = 0; index < 36; index += 1) {
          const second = String(index + 1).padStart(2, "0");
          ids.push(
            await seedConversation(
              owner,
              document,
              `2026-01-01 00:00:${second}.000000+00`,
            ),
          );
        }

        const firstPage = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 36 },
        );
        // P2.0-E R1: the descriptor gained the additive kind/intent fields, so
        // one fewer descriptor fits the fixed byte budget — the cut still
        // happens on the last fetched conversation and the continuation is
        // exact (asserted below).
        expect(firstPage.conversations).toHaveLength(34);
        expect(firstPage.next).not.toBeNull();

        const secondPage = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 36, after: firstPage.next! },
        );
        expect(
          secondPage.conversations.map((conversation) => conversation.id),
        ).toEqual([ids[1], ids[0]]);
        expect(secondPage.next).toBeNull();
        expect(
          [...firstPage.conversations, ...secondPage.conversations]
            .map((conversation) => conversation.id)
            .sort(),
        ).toEqual(ids.sort());
      });

      it("narrows discovery to one document and keeps a null title for an absent revision", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc1 = await seedDocument(owner, "Energy conservation");
        const doc2 = await seedDocument(
          owner,
          "Momentum",
          "2026-01-02 00:00:00.000000+00",
        );
        const conv1 = await seedConversation(owner, doc1, T0);
        await seedConversation(owner, doc2, "2026-01-02 00:00:00.000000+00");
        await seedConversation(
          owner,
          { id: doc1.id, revisionId: randomUUID(), blockId: randomUUID() },
          "2026-01-03 00:00:00.000000+00",
        );

        const result = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 20, documentId: doc1.id },
        );
        expect(result.conversations).toHaveLength(2);
        expect(result.conversations[0]!.documentTitle).toBeNull();
        expect(result.conversations[1]!.id).toBe(conv1);
        expect(result.conversations[1]!.documentTitle).toBe(
          "Energy conservation",
        );
      });

      it("walks keyset pages exactly across microsecond-distinct timestamps", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Keyset");
        const c1 = await seedConversation(
          owner,
          doc,
          "2026-01-01 00:00:00.000123+00",
        );
        const c2 = await seedConversation(
          owner,
          doc,
          "2026-01-01 00:00:00.000456+00",
        );
        const c3 = await seedConversation(
          owner,
          doc,
          "2026-01-02 00:00:00.000000+00",
        );
        const c4 = await seedConversation(
          owner,
          doc,
          "2026-01-03 00:00:00.000000+00",
        );

        const seen: string[] = [];
        let after: string | null = null;
        for (;;) {
          const page = await listOwnedTutorConversations(
            repo,
            principalOf(owner),
            { limit: 1, ...(after === null ? {} : { after }) },
          );
          expect(page.conversations).toHaveLength(1);
          seen.push(page.conversations[0]!.id);
          if (page.next === null) break;
          after = page.next;
          expect(seen.length).toBeLessThan(5);
        }
        expect(seen).toEqual([c4, c3, c2, c1]);

        const firstOwnerPage = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 1 },
        );
        const other = ownerId();
        await seedUser(other);
        const otherDoc = await seedDocument(other, "Other scope");
        const otherConversation = await seedConversation(
          other,
          otherDoc,
          "2026-01-02 00:00:00.000000+00",
        );
        const crossOwner = await listOwnedTutorConversations(
          repo,
          principalOf(other),
          { limit: 20, after: firstOwnerPage.next! },
        );
        expect(crossOwner.conversations.map((c) => c.id)).toEqual([
          otherConversation,
        ]);
        expect(crossOwner.conversations.map((c) => c.id)).not.toContain(c1);
      });

      it("reports an inconsistent conversation through its descriptor", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Consistency");
        const conv1 = await seedConversation(owner, doc, T0);
        await seedTurn(owner, conv1, doc, {
          runId: randomUUID(),
          question: "Is this consistent?",
          status: "failed",
          errorCode: "SESSION_INCONSISTENT",
        });

        const result = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 20 },
        );
        expect(result.conversations[0]!.state).toBe("inconsistent");
      });

      it("rejects malformed cursors with a controlled 400 before any SQL", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Cursor guard");
        await seedConversation(owner, doc, T0);

        for (const bad of [
          "garbage",
          "2026-02-30T00:00:00.000000Z|00000000-0000-0000-0000-000000000000",
          "2026-01-01T00:00:00Z|not-a-uuid",
        ]) {
          await expect(
            listOwnedTutorConversations(repo, principalOf(owner), {
              limit: 10,
              after: bad,
            }),
          ).rejects.toMatchObject({ status: 400, code: "INVALID_CURSOR" });
        }
      });
    });

    describe("reader Ask markers", () => {
      it("returns only blocks with Ask questions in the exact owner and revision scope", async () => {
        const owner = ownerId();
        const otherOwner = ownerId();
        await seedUser(owner);
        await seedUser(otherOwner);
        const doc = await seedDocument(owner, "Ask marker scope");

        const standaloneBlockId = randomUUID();
        const standaloneRunId = randomUUID();
        await superDb.query(
          `INSERT INTO app.agent_runs
             (id, owner_id, run_type, status, idempotency_key, request)
           VALUES ($1, $2, 'contextual_ask', 'succeeded', $3, $4::jsonb)`,
          [
            standaloneRunId,
            owner,
            randomUUID(),
            {
              runType: "contextual_ask",
              documentId: doc.id,
              revisionId: doc.revisionId,
              blockId: standaloneBlockId,
              question: "Standalone question",
            },
          ],
        );
        await superDb.query(
          `INSERT INTO app.ask_interactions
             (run_id, owner_id, document_id, revision_id, block_id, question)
           VALUES ($1, $2, $3, $4, $5, 'Standalone question')`,
          [standaloneRunId, owner, doc.id, doc.revisionId, standaloneBlockId],
        );

        const persistentConversation = await seedConversation(owner, doc, T0);
        await seedTurn(owner, persistentConversation, doc, {
          runId: randomUUID(),
          question: "Persistent question",
          status: "failed",
        });
        const emptyBlockId = randomUUID();
        await superDb.query(
          `INSERT INTO app.tutor_conversations
             (owner_id, document_id, revision_id, block_id)
           VALUES ($1, $2, $3, $4)`,
          [owner, doc.id, doc.revisionId, emptyBlockId],
        );

        expect(
          await listMarkedAskBlockIds(
            repo,
            principalOf(owner),
            doc.id,
            doc.revisionId,
          ),
        ).toEqual([standaloneBlockId, doc.blockId].sort());
        expect(
          await listMarkedAskBlockIds(
            repo,
            principalOf(owner),
            doc.id,
            randomUUID(),
          ),
        ).toEqual([]);
        expect(
          await listMarkedAskBlockIds(
            repo,
            principalOf(otherOwner),
            doc.id,
            doc.revisionId,
          ),
        ).toEqual([]);
      });
    });

    describe("retrieval", () => {
      it("reads messages chronologically question-before-answer, answers only for succeeded runs", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Conversation");
        const conv = await seedConversation(owner, doc, T0);
        const succeededRun = randomUUID();
        const failedRun = randomUUID();
        const runningRun = randomUUID();
        await seedTurn(owner, conv, doc, {
          runId: succeededRun,
          question: "What is energy?",
          answer: "Energy is conserved.",
          status: "succeeded",
          questionAt: "2026-01-02 00:00:00.000000+00",
          answerAt: "2026-01-02 00:00:01.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: failedRun,
          question: "Why does this fail?",
          status: "failed",
          errorCode: "MODEL_ERROR",
          questionAt: "2026-01-03 00:00:00.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: runningRun,
          question: "Is this running?",
          status: "running",
          questionAt: "2026-01-04 00:00:00.000000+00",
        });

        const result = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        expect(result).not.toBeNull();
        expect(result!.next).toBeNull();
        expect(result!.conversation.id).toBe(conv);
        expect(result!.conversation.documentTitle).toBe("Conversation");
        expect(result!.messages.map((m) => m.role)).toEqual([
          "question",
          "answer",
          "question",
          "question",
        ]);
        expect(result!.messages.map((m) => m.status)).toEqual([
          "succeeded",
          "succeeded",
          "failed",
          "running",
        ]);
        expect(result!.messages[0]!.text).toBe("What is energy?");
        expect(result!.messages[1]!.text).toBe("Energy is conserved.");
        expect(result!.messages[2]!.text).toBe("Why does this fail?");
        expect(result!.messages[2]!.errorCode).toBe("MODEL_ERROR");
        expect(result!.messages[3]!.text).toBe("Is this running?");
        expect(result!.messages[3]!.omitted).toBeNull();
      });

      it("never shows an answer that is not matched to its question run and conversation", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Anchors");
        const conv = await seedConversation(owner, doc, T0);
        const otherConv = await seedConversation(
          owner,
          doc,
          "2026-01-02 00:00:00.000000+00",
        );
        const forgedRun = randomUUID();
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "Failed but has an answer row?",
          answer: "Never surfaced.",
          status: "failed",
          questionAt: "2026-01-03 00:00:00.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: forgedRun,
          question: "Foreign answer?",
          answer: "Not yours to read.",
          answerInConversation: otherConv,
          status: "succeeded",
          questionAt: "2026-01-04 00:00:00.000000+00",
        });

        const result = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        expect(result!.messages.map((m) => m.role)).toEqual([
          "question",
          "question",
        ]);
        expect(result!.messages.map((m) => m.text)).toEqual([
          "Failed but has an answer row?",
          "Foreign answer?",
        ]);
      });

      it("isolates one run with the runId filter", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Direct evidence");
        const conv = await seedConversation(owner, doc, T0);
        const first = randomUUID();
        const second = randomUUID();
        await seedTurn(owner, conv, doc, {
          runId: first,
          question: "First question",
          answer: "First answer",
          status: "succeeded",
          questionAt: "2026-01-02 00:00:00.000000+00",
          answerAt: "2026-01-02 00:00:01.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: second,
          question: "Second question",
          answer: "Second answer",
          status: "succeeded",
          questionAt: "2026-01-03 00:00:00.000000+00",
          answerAt: "2026-01-03 00:00:01.000000+00",
        });

        const result = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, runId: second, limit: 20 },
        );
        expect(result!.messages).toHaveLength(2);
        expect(result!.messages.map((m) => m.runId)).toEqual([second, second]);
        expect(result!.messages[0]!.text).toBe("Second question");
        expect(result!.messages[1]!.text).toBe("Second answer");
      });

      it("omits an individually oversized message explicitly and keeps every other message", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Oversize");
        const conv = await seedConversation(owner, doc, T0);
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "Tiny question",
          status: "succeeded",
          questionAt: "2026-01-02 00:00:00.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "Before the giant answer",
          answer: OVERSIZED_ANSWER,
          status: "succeeded",
          questionAt: "2026-01-03 00:00:00.000000+00",
          answerAt: "2026-01-03 00:00:01.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "After the giant answer",
          answer: "Small again",
          status: "succeeded",
          questionAt: "2026-01-04 00:00:00.000000+00",
          answerAt: "2026-01-04 00:00:01.000000+00",
        });

        const result = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        expect(result!.messages).toHaveLength(5);
        const giant = result!.messages[2]!;
        expect(giant.text).toBeNull();
        expect(giant.omitted).toBe("too_large");
        expect(giant.role).toBe("answer");
        expect(result!.messages[1]!.text).toBe("Before the giant answer");
        expect(result!.messages[3]!.text).toBe("After the giant answer");
        expect(result!.messages[4]!.text).toBe("Small again");
        expect(
          Buffer.byteLength(JSON.stringify(result), "utf8"),
        ).toBeLessThanOrEqual(MAX_AGENT_READ_RESULT_BYTES);
      });

      it("PR #128 R4: reads a committed answer longer than the old 12_000 ceiling in full", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Long answers");
        const conv = await seedConversation(owner, doc, T0);
        const answer = "a".repeat(15_000);
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "Give a long answer",
          answer,
          status: "succeeded",
          questionAt: "2026-01-02 00:00:00.000000+00",
          answerAt: "2026-01-02 00:00:01.000000+00",
        });

        const result = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        expect(result).not.toBeNull();
        const read = result!.messages.find((m) => m.role === "answer")!;
        expect(read.omitted).toBeNull();
        expect(read.text).toBe(answer);
        // The runtime tool-result validation (workspace-read.ts parses every
        // result against this schema) accepts the long answer — before
        // PR #128 R4 the 12_000 ceiling made this parse fail and the read
        // tool error out on any conversation holding such an answer.
        expect(() =>
          agentReadConversationResultSchema.parse(result),
        ).not.toThrow();
        expect(
          Buffer.byteLength(JSON.stringify(result), "utf8"),
        ).toBeLessThanOrEqual(MAX_AGENT_READ_RESULT_BYTES);

        // Ownership is unchanged: a foreign principal sees nothing.
        const foreign = await readCommittedTutorMessages(
          repo,
          principalOf(ownerId()),
          { conversationId: conv, limit: 20 },
        );
        expect(foreign).toBeNull();
      });

      it("PR #128 R4: paginates around a 30_000-code-point answer and reads it in full", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Paginated long answers");
        const conv = await seedConversation(owner, doc, T0);
        const answer = "b".repeat(30_000);
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "Before",
          answer: "Small before",
          status: "succeeded",
          questionAt: "2026-01-02 00:00:00.000000+00",
          answerAt: "2026-01-02 00:00:01.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "Give a very long answer",
          answer,
          status: "succeeded",
          questionAt: "2026-01-03 00:00:00.000000+00",
          answerAt: "2026-01-03 00:00:01.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "After",
          answer: "Small after",
          status: "succeeded",
          questionAt: "2026-01-04 00:00:00.000000+00",
          answerAt: "2026-01-04 00:00:01.000000+00",
        });

        // Walk the keyset pages exactly like the agent tool consumer does.
        const collected: string[] = [];
        let after: string | undefined;
        for (let page = 0; page < 10; page++) {
          const result = await readCommittedTutorMessages(
            repo,
            principalOf(owner),
            { conversationId: conv, limit: 20, ...(after ? { after } : {}) },
          );
          expect(result).not.toBeNull();
          expect(() =>
            agentReadConversationResultSchema.parse(result),
          ).not.toThrow();
          expect(
            Buffer.byteLength(JSON.stringify(result), "utf8"),
          ).toBeLessThanOrEqual(MAX_AGENT_READ_RESULT_BYTES);
          for (const message of result!.messages) {
            if (message.text !== null) collected.push(message.text);
          }
          if (result!.next === null) break;
          after = result!.next;
        }
        expect(collected).toContain(answer);
        expect(collected).toContain("Small before");
        expect(collected).toContain("Small after");
      });

      it("PR #128 R4: omits an over-page-budget long answer explicitly without breaking the page", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Oversized long answers");
        const conv = await seedConversation(owner, doc, T0);
        // 13_000 CJK code points = 39_000 bytes: over the learner-old ceiling
        // AND over the 32_768-byte page budget, so the page machinery omits it
        // explicitly instead of erroring or truncating.
        const answer = "漢".repeat(13_000);
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "Before",
          answer: "Small before",
          status: "succeeded",
          questionAt: "2026-01-02 00:00:00.000000+00",
          answerAt: "2026-01-02 00:00:01.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "Give a huge answer",
          answer,
          status: "succeeded",
          questionAt: "2026-01-03 00:00:00.000000+00",
          answerAt: "2026-01-03 00:00:01.000000+00",
        });
        await seedTurn(owner, conv, doc, {
          runId: randomUUID(),
          question: "After",
          answer: "Small after",
          status: "succeeded",
          questionAt: "2026-01-04 00:00:00.000000+00",
          answerAt: "2026-01-04 00:00:01.000000+00",
        });

        const result = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        expect(result).not.toBeNull();
        expect(() =>
          agentReadConversationResultSchema.parse(result),
        ).not.toThrow();
        const giant = result!.messages.find(
          (m) => m.role === "answer" && m.omitted === "too_large",
        );
        expect(giant).toBeDefined();
        expect(giant!.text).toBeNull();
        // The conversation stays readable around the omitted message.
        const texts = result!.messages
          .map((m) => m.text)
          .filter((t): t is string => t !== null);
        expect(texts).toContain("Small before");
        expect(texts).toContain("Small after");
      });

      it("continues a large conversation across bounded result pages", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Budget");
        const conv = await seedConversation(owner, doc, T0);
        for (let i = 0; i < 6; i++) {
          await seedTurn(owner, conv, doc, {
            runId: randomUUID(),
            question: `Question ${i}`,
            answer: "A".repeat(6000),
            status: "succeeded",
            questionAt: `2026-01-0${2 + i} 00:00:00.000000+00`,
            answerAt: `2026-01-0${2 + i} 00:00:01.000000+00`,
          });
        }

        const result = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        const pages = [result!];
        for (let pageNumber = 0; pages.at(-1)!.next !== null; pageNumber++) {
          if (pageNumber >= 2) throw new Error("pagination did not converge");
          const next = await readCommittedTutorMessages(
            repo,
            principalOf(owner),
            {
              conversationId: conv,
              limit: 20,
              after: pages.at(-1)!.next!,
            },
          );
          if (next === null) throw new Error("conversation disappeared");
          pages.push(next);
        }
        expect(pages.length).toBeGreaterThan(1);
        for (const page of pages) {
          expect(
            Buffer.byteLength(JSON.stringify(page), "utf8"),
          ).toBeLessThanOrEqual(MAX_AGENT_READ_RESULT_BYTES);
        }
        const messages = pages.flatMap((page) => page.messages);
        expect(messages).toHaveLength(12);
        expect(messages.map((message) => message.role)).toEqual([
          "question",
          "answer",
          "question",
          "answer",
          "question",
          "answer",
          "question",
          "answer",
          "question",
          "answer",
          "question",
          "answer",
        ]);
        expect(
          messages.filter((message) => message.omitted === null),
        ).toHaveLength(12);
        expect(messages.map((message) => message.text)).toEqual(
          Array.from({ length: 6 }, (_, index) => [
            `Question ${index}`,
            "A".repeat(6_000),
          ]).flat(),
        );
      });

      it("returns an exact-fit terminal message without reserving a nonexistent cursor", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const title = "\u0002".repeat(198) + "漢x";
        const doc = await seedDocument(owner, title);
        const conv = await seedConversation(owner, doc, T0);
        const question = "question";
        const runId = randomUUID();
        await seedTurn(owner, conv, doc, {
          runId,
          question,
          status: "succeeded",
        });
        const first = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          {
            conversationId: conv,
            limit: 1,
          },
        );
        const answerId = randomUUID();
        const entry = {
          id: answerId,
          runId,
          role: "answer",
          status: "succeeded",
          errorCode: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          text: "漢🧪",
          omitted: null,
        };
        const emptySize = Buffer.byteLength(
          JSON.stringify({
            ok: true,
            data: {
              conversation: first!.conversation,
              messages: [entry],
              next: null,
            },
          }),
          "utf8",
        );
        const remaining = MAX_AGENT_READ_RESULT_BYTES - emptySize;
        const text =
          entry.text +
          "\u0001".repeat(Math.floor(remaining / 6)) +
          "x".repeat(remaining % 6);
        await superDb.query(
          `INSERT INTO app.tutor_messages (id, conversation_id, owner_id, run_id, role, text, created_at)
           VALUES ($1, $2, $3, $4, 'answer', $5, '2026-01-01T00:00:00.000001Z')`,
          [answerId, conv, owner, runId, text],
        );
        const beforeAnswer = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          {
            conversationId: conv,
            limit: 1,
          },
        );
        expect(beforeAnswer!.next).not.toBeNull();
        const after = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          {
            conversationId: conv,
            after: beforeAnswer!.next!,
            limit: 20,
          },
        );
        expect(after!.next).toBeNull();
        expect(after!.messages).toEqual([{ ...entry, text }]);
        expect(
          Buffer.byteLength(JSON.stringify({ ok: true, data: after }), "utf8"),
        ).toBe(MAX_AGENT_READ_RESULT_BYTES);
      });

      it("paginates reads by keyset without gaps or duplicates", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Walk");
        const conv = await seedConversation(owner, doc, T0);
        for (let i = 0; i < 4; i++) {
          await seedTurn(owner, conv, doc, {
            runId: randomUUID(),
            question: `Walk question ${i}`,
            answer: `Walk answer ${i}`,
            status: "succeeded",
            questionAt: `2026-01-0${2 + i} 00:00:00.000000+00`,
            answerAt: `2026-01-0${2 + i} 00:00:01.000000+00`,
          });
        }
        const full = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        expect(full).not.toBeNull();

        const walked: string[] = [];
        let after: string | null = null;
        for (;;) {
          const page = await readCommittedTutorMessages(
            repo,
            principalOf(owner),
            {
              conversationId: conv,
              limit: 3,
              ...(after === null ? {} : { after }),
            },
          );
          expect(page).not.toBeNull();
          walked.push(...page!.messages.map((m) => m.id));
          if (page!.next === null) break;
          after = page!.next;
          expect(walked.length).toBeLessThan(20);
        }
        expect(walked).toEqual(full!.messages.map((m) => m.id));
        expect(new Set(walked).size).toBe(walked.length);
      });

      it("reads a bounded page from a 1000-turn committed history", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Long history");
        const conv = await seedConversation(owner, doc, T0);
        const seeded = await superDb.query(
          `WITH runs AS (
             INSERT INTO app.agent_runs
               (id, owner_id, run_type, status, idempotency_key, request, output,
                created_at, finished_at)
             SELECT gen_random_uuid(), $1, 'contextual_ask', 'succeeded',
                    gen_random_uuid(),
                    jsonb_build_object(
                      'runType', 'contextual_ask',
                      'documentId', $2::uuid,
                      'revisionId', $3::uuid,
                      'blockId', $4::uuid,
                      'conversationId', $5::uuid,
                      'question', 'Long history question ' || g
                    ),
                    jsonb_build_object('text', 'Long history answer.'),
                    '2026-01-01 00:00:00+00'::timestamptz + g * interval '1 second',
                    '2026-01-01 00:00:00+00'::timestamptz + g * interval '1 second' + interval '1 microsecond'
             FROM generate_series(1, 1000) AS series(g)
             RETURNING id, request->>'question' AS question, created_at
           )
           INSERT INTO app.tutor_messages
             (conversation_id, owner_id, run_id, role, text, created_at)
           SELECT $5::uuid, $1, id, 'question', question, created_at FROM runs
           UNION ALL
           SELECT $5::uuid, $1, id, 'answer', 'Long history answer.',
                  created_at + interval '1 microsecond'
           FROM runs`,
          [owner, doc.id, doc.revisionId, doc.blockId, conv],
        );
        expect(seeded.rowCount).toBe(2_000);

        const started = performance.now();
        const page = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        const elapsedMs = Number((performance.now() - started).toFixed(2));
        expect(page).not.toBeNull();
        if (page === null) throw new Error("conversation disappeared");
        expect(page.messages).toHaveLength(20);
        expect(page.next).not.toBeNull();
        const resultBytes = Buffer.byteLength(JSON.stringify(page), "utf8");
        expect(resultBytes).toBeLessThanOrEqual(MAX_AGENT_READ_RESULT_BYTES);
        console.log(
          `[agent-conversation-scale] turns=1000 messages=2000 first_page=20 elapsed_ms=${elapsedMs} bytes=${resultBytes}`,
        );
      });

      it("returns null for a missing or foreign conversation", async () => {
        const owner = ownerId();
        const other = ownerId();
        await seedUser(owner);
        await seedUser(other);
        const doc = await seedDocument(owner, "Mine");
        const conv = await seedConversation(owner, doc, T0);
        const foreign = await seedConversation(
          other,
          await seedDocument(other, "Theirs"),
          T0,
        );

        expect(
          await readCommittedTutorMessages(repo, principalOf(owner), {
            conversationId: foreign,
            limit: 20,
          }),
        ).toBeNull();
        expect(
          await readCommittedTutorMessages(repo, principalOf(owner), {
            conversationId: randomUUID(),
            limit: 20,
          }),
        ).toBeNull();
        expect(
          await readCommittedTutorMessages(repo, principalOf(owner), {
            conversationId: conv,
            limit: 20,
          }),
        ).not.toBeNull();
        await expect(
          readCommittedTutorMessages(repo, principalOf(owner), {
            conversationId: conv,
            limit: 20,
            after: "malformed",
          }),
        ).rejects.toMatchObject({ status: 400, code: "INVALID_CURSOR" });
      });
    });

    describe("P2.0-E R1 global conversations", () => {
      it("discovers global conversations alongside block ones, with kind and document filters", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Anchored");
        const blockConv = await seedConversation(owner, doc, T0);
        const globalOnboarding = await seedGlobalConversation(
          owner,
          "onboarding",
          "2026-01-02 00:00:00.000000+00",
        );
        const globalLearning = await seedGlobalConversation(
          owner,
          "learning",
          "2026-01-03 00:00:00.000000+00",
        );

        const all = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 20 },
        );
        expect(all.conversations.map((c) => c.id)).toEqual([
          globalLearning,
          globalOnboarding,
          blockConv,
        ]);
        const globalDescriptor = all.conversations[0]!;
        expect(globalDescriptor.kind).toBe("global");
        expect(globalDescriptor.intent).toBe("learning");
        expect(globalDescriptor.documentId).toBeNull();
        expect(globalDescriptor.revisionId).toBeNull();
        expect(globalDescriptor.blockId).toBeNull();
        expect(globalDescriptor.documentTitle).toBeNull();
        const blockDescriptor = all.conversations[2]!;
        expect(blockDescriptor.kind).toBe("block");
        expect(blockDescriptor.intent).toBeNull();
        expect(blockDescriptor.documentId).toBe(doc.id);
        expect(blockDescriptor.documentTitle).toBe("Anchored");

        const globalsOnly = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 20, kind: "global" },
        );
        expect(globalsOnly.conversations.map((c) => c.id)).toEqual([
          globalLearning,
          globalOnboarding,
        ]);

        const blocksOnly = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 20, kind: "block" },
        );
        expect(blocksOnly.conversations.map((c) => c.id)).toEqual([blockConv]);

        // A document filter never matches global conversations.
        const byDoc = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 20, documentId: doc.id },
        );
        expect(byDoc.conversations.map((c) => c.id)).toEqual([blockConv]);
      });

      it("paginates a mixed block/global owner scope by keyset without gaps", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const doc = await seedDocument(owner, "Mixed");
        const ids: string[] = [];
        for (let i = 0; i < 3; i++) {
          ids.push(
            await seedConversation(
              owner,
              doc,
              `2026-01-0${i + 1} 00:00:00.000000+00`,
            ),
          );
        }
        for (let i = 0; i < 2; i++) {
          ids.push(
            await seedGlobalConversation(
              owner,
              i === 0 ? "onboarding" : "learning",
              `2026-01-1${i} 00:00:00.000000+00`,
            ),
          );
        }
        const seen: string[] = [];
        let after: string | null = null;
        for (;;) {
          const page = await listOwnedTutorConversations(
            repo,
            principalOf(owner),
            { limit: 1, ...(after === null ? {} : { after }) },
          );
          expect(page.conversations).toHaveLength(1);
          seen.push(page.conversations[0]!.id);
          if (page.next === null) break;
          after = page.next;
          expect(seen.length).toBeLessThan(8);
        }
        expect(seen).toHaveLength(5);
        expect(new Set(seen).size).toBe(5);
        expect(seen).toEqual([...ids].reverse());
      });

      it("retrieves an earlier global conversation's committed messages with bounded pages", async () => {
        const owner = ownerId();
        await seedUser(owner);
        const conv = await seedGlobalConversation(owner, "onboarding", T0);
        const okRun = randomUUID();
        const failedRun = randomUUID();
        await seedGlobalTurn(owner, conv, {
          runId: okRun,
          question: "What should I learn first?",
          status: "succeeded",
          answer: "Let's map fluid mechanics.",
          questionAt: "2026-01-01 00:00:00.000000+00",
          answerAt: "2026-01-01 00:00:01.000000+00",
        });
        await seedGlobalTurn(owner, conv, {
          runId: failedRun,
          question: "And what about turbulence?",
          status: "failed",
          errorCode: "PROVIDER_ERROR",
          questionAt: "2026-01-01 00:01:00.000000+00",
        });

        const page = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, limit: 20 },
        );
        expect(page).not.toBeNull();
        if (page === null) throw new Error("global conversation missing");
        expect(page.conversation.kind).toBe("global");
        expect(page.conversation.intent).toBe("onboarding");
        expect(page.conversation.documentId).toBeNull();
        expect(page.messages.map((m) => [m.role, m.status])).toEqual([
          ["question", "succeeded"],
          ["answer", "succeeded"],
          ["question", "failed"],
        ]);
        expect(page.messages[1]?.text).toBe("Let's map fluid mechanics.");
        // The failed turn never publishes an answer.
        expect(
          page.messages.some(
            (m) => m.role === "answer" && m.runId === failedRun,
          ),
        ).toBe(false);
        expect(page.next).toBeNull();

        // runId isolation works for global conversations too.
        const isolated = await readCommittedTutorMessages(
          repo,
          principalOf(owner),
          { conversationId: conv, runId: failedRun, limit: 20 },
        );
        expect(isolated?.messages).toHaveLength(1);
        expect(isolated?.messages[0]?.status).toBe("failed");
        expect(isolated?.messages[0]?.errorCode).toBe("PROVIDER_ERROR");
      });

      it("denies cross-owner discovery and retrieval of global conversations", async () => {
        const owner = ownerId();
        const other = ownerId();
        await seedUser(owner);
        await seedUser(other);
        const conv = await seedGlobalConversation(owner, "learning", T0);
        await seedGlobalTurn(owner, conv, {
          runId: randomUUID(),
          question: "Secret onboarding question",
          status: "succeeded",
          answer: "Secret answer",
        });

        expect(
          await readCommittedTutorMessages(repo, principalOf(other), {
            conversationId: conv,
            limit: 20,
          }),
        ).toBeNull();
        const otherList = await listOwnedTutorConversations(
          repo,
          principalOf(other),
          { limit: 20 },
        );
        expect(otherList.conversations.map((c) => c.id)).not.toContain(conv);
        const ownerList = await listOwnedTutorConversations(
          repo,
          principalOf(owner),
          { limit: 20, kind: "global" },
        );
        expect(ownerList.conversations.map((c) => c.id)).toContain(conv);
      });
    });
  },
);

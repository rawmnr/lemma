import {
  boolean,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { user } from "./auth-schema.js";

import type {
  AskAttachmentSummary,
  ConversationIntent,
  PersonalContextBinding,
  ReflectionRequest,
} from "@lemma/contracts";

/** drizzle 0.45 has no `bytea` builder in pg-core; declare the column type. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

const app = pgSchema("app");

export interface ProviderCapabilitiesShape {
  text: boolean;
  image: boolean;
  tools: boolean;
  structured: boolean;
  /** Audio input (speech-to-text); absent in rows written before P1.3-A. */
  audio?: boolean;
}

export const providerConnections = app.table("provider_connections", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  protocol: text("protocol").notNull(),
  providerId: text("provider_id"),
  baseUrl: text("base_url"),
  allowPrivateNetwork: boolean("allow_private_network")
    .notNull()
    .default(false),
  /** Explicit admin intent: the provider needs no API key (no ambient or outbound Authorization). */
  keyless: boolean("keyless").notNull().default(false),
  timeoutMs: integer("timeout_ms").notNull().default(30_000),
  enabled: boolean("enabled").notNull().default(true),
  health: text("health").notNull().default("unknown"),
  lastTestAt: timestamp("last_test_at", { withTimezone: true, mode: "date" }),
  lastTestError: text("last_test_error"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export const encryptedSecrets = app.table("encrypted_secrets", {
  id: uuid("id").primaryKey().defaultRandom(),
  providerConnectionId: uuid("provider_connection_id")
    .notNull()
    .references(() => providerConnections.id, { onDelete: "cascade" }),
  kind: text("kind").notNull().default("api_key"),
  keyIdentifier: text("key_identifier").notNull(),
  payload: bytea("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export const models = app.table(
  "models",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    providerConnectionId: uuid("provider_connection_id")
      .notNull()
      .references(() => providerConnections.id, { onDelete: "cascade" }),
    modelId: text("model_id").notNull(),
    displayName: text("display_name").notNull(),
    capabilities: jsonb("capabilities")
      .$type<ProviderCapabilitiesShape>()
      .notNull(),
    probedCapabilities: jsonb(
      "probed_capabilities",
    ).$type<ProviderCapabilitiesShape | null>(),
    contextLimit: integer("context_limit"),
    outputLimit: integer("output_limit"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex("models_provider_model_key").on(
      t.providerConnectionId,
      t.modelId,
    ),
  ],
);

export const roleRoutes = app.table("role_routes", {
  role: text("role").primaryKey(),
  modelId: uuid("model_id").references(() => models.id, {
    onDelete: "set null",
  }),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
  updatedBy: text("updated_by"),
});

export interface RunUsageShape {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

export const agentRuns = app.table(
  "agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "restrict" }),
    runType: text("run_type").notNull().default("diagnostic"),
    status: text("status").notNull().default("queued"),
    idempotencyKey: uuid("idempotency_key").notNull(),
    request: jsonb("request")
      .$type<
        | {
            idempotencyKey: string;
            prompt?: string;
            /** P2.0-D1: server-generated admitted-context binding. */
            personalContext?: PersonalContextBinding;
          }
        | {
            idempotencyKey: string;
            /** P2.0-E: absent on global conversation turns (no document anchor). */
            documentId?: string;
            revisionId?: string;
            blockId?: string;
            question: string;
            conversationId?: string;
            /** P2.0-E: intent of a global conversation turn. */
            intent?: ConversationIntent;
            /** P1.2-D2: content fingerprints of the accepted attachments. */
            attachments?: AskAttachmentSummary[];
            /** P2.0-D1: server-generated admitted-context binding. */
            personalContext?: PersonalContextBinding;
          }
        | {
            idempotencyKey: string;
            /** P2.0-D4: server-bound reflection source batch. */
            reflection: ReflectionRequest;
            /** P2.0-D1: server-generated admitted-context binding. */
            personalContext?: PersonalContextBinding;
          }
      >()
      .notNull(),
    output: jsonb("output").$type<{ text: string } | null>(),
    usage: jsonb("usage").$type<RunUsageShape | null>(),
    errorCode: text("error_code"),
    jobId: text("job_id"),
    providerName: text("provider_name"),
    modelName: text("model_name"),
    cancelRequestedAt: timestamp("cancel_requested_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Mirrors migration 0004_lifecycle.sql (durable run settlement).
    attempt: integer("attempt").notNull().default(0),
    deadlineAt: timestamp("deadline_at", { withTimezone: true, mode: "date" }),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("agent_runs_owner_created_idx").on(t.ownerId, t.createdAt),
    uniqueIndex("agent_runs_id_owner_unique").on(t.id, t.ownerId),
    uniqueIndex("agent_runs_owner_idempotency_key").on(
      t.ownerId,
      t.idempotencyKey,
    ),
  ],
);

/** Worker reauthorization directory; written transactionally with the run. */
export const runOwnership = app.table(
  "run_ownership",
  {
    runId: uuid("run_id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    /**
     * P2.0-D4: admission timestamp of the run, kept in this non-RLS
     * directory so the bounded reconciler can order candidate owners by
     * latest activity without touching the FORCE RLS run table.
     */
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    foreignKey({
      name: "run_ownership_run_owner_fk",
      columns: [t.runId, t.ownerId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId],
    }).onDelete("cascade"),
  ],
);

export const usageEvents = app.table(
  "usage_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    runId: uuid("run_id").notNull(),
    ownerId: text("owner_id").notNull(),
    providerConnectionId: uuid("provider_connection_id"),
    modelId: uuid("model_id"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    costUsd: numeric("cost_usd", { precision: 14, scale: 8 }),
    durationMs: integer("duration_ms"),
    recordedAt: timestamp("recorded_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("usage_events_owner_idx").on(t.ownerId),
    foreignKey({
      name: "usage_events_run_owner_fk",
      columns: [t.runId, t.ownerId],
      foreignColumns: [agentRuns.id, agentRuns.ownerId],
    }).onDelete("cascade"),
  ],
);

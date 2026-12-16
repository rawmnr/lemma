import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import type { CapabilityRole } from "@lemma/contracts";
import {
  capabilityRoleSchema,
  modelInputSchema,
  modelSummarySchema,
  openRouterLoginInputSchema,
  openRouterLoginStartSchema,
  providerModelCatalogSchema,
  providerInputSchema,
  providerPatchSchema,
  providerSummarySchema,
  providerTestResultSchema,
  routeInputSchema,
  routeSummarySchema,
} from "@lemma/contracts";
import {
  encryptedSecrets,
  models as modelsTable,
  providerConnections,
  roleRoutes,
} from "../db/domain-schema.js";
import type { AppDb } from "../db/pool.js";
import { withPrincipal, type Principal } from "../db/principal.js";
import {
  ApiError,
  httpError,
  isPgUniqueViolation,
  parseBody,
} from "../http/errors.js";
import type { AppEnv } from "../http/env.js";
import type { Envelope } from "../crypto/envelope.js";
import {
  ProviderCallError,
  runDiagnosticCompletion,
  type DiagnosticModelRef,
} from "../llm/pi.js";
import { ProviderSecurityError } from "../providers/secure-fetch.js";
import { providerSecretContext } from "../providers/secrets.js";
import {
  fetchOpenRouterModelCatalog,
  isOpenRouterBaseUrl,
  OpenRouterCatalogError,
} from "./openrouter-catalog.js";
import {
  beginOpenRouterLogin,
  cancelOpenRouterLogin,
  completeOpenRouterLogin,
} from "./openrouter-login.js";

const PROBE_ERROR_MESSAGES: Record<string, string> = {
  MISSING_CREDENTIAL: "No API key is configured for this provider.",
  MISSING_BASE_URL: "The provider has no base URL.",
  REQUEST_ABORTED: "The probe timed out or was aborted.",
  PROVIDER_ERROR: "The provider rejected the probe request.",
  NETWORK_POLICY: "The provider destination was denied by the network policy.",
  DESTINATION_DENIED:
    "The provider destination was denied by the network policy.",
  PROVIDER_TEST_FAILED: "The provider test failed.",
};

function safeProbeMessage(errorCode: string): string {
  return PROBE_ERROR_MESSAGES[errorCode] ?? "The provider test failed.";
}

const SECRET_CONTEXT = providerSecretContext;

export interface CatalogDeps {
  db: AppDb;
  envelope: Envelope | null;
  defaultMaxOutputTokens: number;
}

interface ProviderRow {
  id: string;
  name: string;
  protocol: "pi_native" | "openai_compatible";
  providerId: string | null;
  baseUrl: string | null;
  allowPrivateNetwork: boolean;
  keyless: boolean;
  timeoutMs: number;
  enabled: boolean;
  health: "unknown" | "ok" | "failed";
  lastTestAt: Date | null;
  lastTestError: string | null;
}

interface SecretRow {
  payload: Buffer;
  keyIdentifier: string;
}

function normalizeBaseUrl(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function iso(d: Date | null): string | null {
  return d ? new Date(d).toISOString() : null;
}

function toProviderSummary(provider: ProviderRow, hasApiKey: boolean) {
  const common = {
    id: provider.id,
    name: provider.name,
    timeoutMs: provider.timeoutMs,
    enabled: provider.enabled,
    keyless: provider.keyless,
    hasApiKey,
    health: provider.health,
    lastTestAt: iso(provider.lastTestAt),
  };
  if (provider.protocol === "pi_native") {
    return providerSummarySchema.parse({
      ...common,
      protocol: "pi_native" as const,
      providerId: "openai" as const,
      baseUrl: null,
    });
  }
  return providerSummarySchema.parse({
    ...common,
    protocol: "openai_compatible" as const,
    providerId: null,
    baseUrl: provider.baseUrl!,
    allowPrivateNetwork: provider.allowPrivateNetwork,
  });
}

async function getProviderWithSecret(
  db: AppDb,
  principal: Principal,
  providerId: string,
): Promise<{ provider: ProviderRow; secret: SecretRow | null } | null> {
  return withPrincipal(db, principal, async (tx) => {
    const prov = await tx
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.id, providerId))
      .limit(1);
    if (!prov[0]) return null;
    const secrets = await tx
      .select()
      .from(encryptedSecrets)
      .where(eq(encryptedSecrets.providerConnectionId, providerId))
      .limit(1);
    const provider: ProviderRow = prov[0] as ProviderRow;
    const secret: SecretRow | null = secrets[0]
      ? { payload: secrets[0].payload, keyIdentifier: secrets[0].keyIdentifier }
      : null;
    return { provider, secret };
  });
}

async function apiKeyOf(
  deps: CatalogDeps,
  secret: SecretRow | null,
  providerId: string,
): Promise<string | null> {
  if (!secret) return null;
  if (!deps.envelope)
    throw new ApiError(
      500,
      "MISSING_ENCRYPTION_KEY",
      "Encryption key is not configured.",
    );
  if (secret.keyIdentifier !== deps.envelope.keyId) {
    throw new ApiError(
      500,
      "SECRET_KEY_ROTATED",
      "Secret was sealed with a different master key; re-enter the API key.",
    );
  }
  return deps.envelope.open(secret.payload, SECRET_CONTEXT(providerId));
}

export function adminCatalogApi(deps: CatalogDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const adminPrincipalOf = (c: Context<AppEnv>): Principal => ({
    id: c.get("user").id,
    role: "admin",
  });

  // ---- providers ----------------------------------------------------------

  app.get("/providers", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const rows = await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      const providers = await tx
        .select()
        .from(providerConnections)
        .orderBy(desc(providerConnections.createdAt));
      const secrets = await tx
        .select({ providerId: encryptedSecrets.providerConnectionId })
        .from(encryptedSecrets);
      const withSecrets = new Set(secrets.map((s) => s.providerId));
      return providers.map((p) =>
        toProviderSummary(p as ProviderRow, withSecrets.has(p.id)),
      );
    });
    return c.json(rows);
  });

  app.post("/providers", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const body = await parseBody(c, providerInputSchema);
    if (!body.ok) return body.response;
    const input = body.value;
    const id = randomUUID();
    await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      const values = {
        id,
        name: input.name,
        protocol: input.protocol,
        providerId: input.protocol === "pi_native" ? ("openai" as const) : null,
        baseUrl:
          input.protocol === "openai_compatible"
            ? normalizeBaseUrl(input.baseUrl)
            : null,
        allowPrivateNetwork:
          input.protocol === "openai_compatible"
            ? input.allowPrivateNetwork
            : false,
        keyless: input.keyless ?? false,
        timeoutMs: input.timeoutMs,
        enabled: input.enabled,
        health: "unknown" as const,
      };
      try {
        await tx.insert(providerConnections).values(values);
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          throw new ApiError(
            409,
            "PROVIDER_NAME_EXISTS",
            "A provider with this name already exists.",
          );
        }
        throw err;
      }
      if (input.apiKey) {
        if (!deps.envelope)
          throw new ApiError(
            500,
            "MISSING_ENCRYPTION_KEY",
            "Encryption key is not configured; cannot store an API key.",
          );
        const payload = deps.envelope.seal(input.apiKey, SECRET_CONTEXT(id));
        await tx.insert(encryptedSecrets).values({
          providerConnectionId: id,
          kind: "api_key",
          keyIdentifier: deps.envelope.keyId,
          payload,
        });
      }
    });
    const found = await getProviderWithSecret(deps.db, adminPrincipal, id);
    return c.json(
      toProviderSummary(found!.provider, found!.secret !== null),
      201,
    );
  });

  app.patch("/providers/:id", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const providerId = c.req.param("id");
    const body = await parseBody(c, providerPatchSchema);
    if (!body.ok) return body.response;
    await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      const existing = await tx
        .select()
        .from(providerConnections)
        .where(eq(providerConnections.id, providerId))
        .limit(1);
      if (!existing[0])
        throw new ApiError(404, "PROVIDER_NOT_FOUND", "Provider not found.");
      const patch = body.value;
      const updates: Partial<typeof providerConnections.$inferInsert> = {
        updatedAt: new Date(),
      };
      if (patch.name !== undefined) updates.name = patch.name;
      if (patch.timeoutMs !== undefined) updates.timeoutMs = patch.timeoutMs;
      if (patch.enabled !== undefined) updates.enabled = patch.enabled;
      if (existing[0].protocol === "openai_compatible") {
        if (patch.baseUrl !== undefined)
          updates.baseUrl = normalizeBaseUrl(patch.baseUrl);
        if (patch.allowPrivateNetwork !== undefined)
          updates.allowPrivateNetwork = patch.allowPrivateNetwork;
      } else if (
        patch.baseUrl !== undefined ||
        patch.allowPrivateNetwork !== undefined
      ) {
        throw new ApiError(
          422,
          "UNSUPPORTED_PROTOCOL_FIELD",
          "pi_native providers do not take a base URL or network policy.",
        );
      }
      if (patch.apiKey !== undefined) {
        if (patch.apiKey === null) {
          // Explicit keyless/clear: remove the stored credential entirely.
          await tx
            .delete(encryptedSecrets)
            .where(eq(encryptedSecrets.providerConnectionId, providerId));
        } else {
          if (!deps.envelope)
            throw new ApiError(
              500,
              "MISSING_ENCRYPTION_KEY",
              "Encryption key is not configured; cannot store an API key.",
            );
          await tx
            .insert(encryptedSecrets)
            .values({
              providerConnectionId: providerId,
              kind: "api_key",
              keyIdentifier: deps.envelope.keyId,
              payload: deps.envelope.seal(
                patch.apiKey,
                SECRET_CONTEXT(providerId),
              ),
            })
            .onConflictDoUpdate({
              target: [
                encryptedSecrets.providerConnectionId,
                encryptedSecrets.kind,
              ],
              set: {
                payload: deps.envelope.seal(
                  patch.apiKey,
                  SECRET_CONTEXT(providerId),
                ),
                keyIdentifier: deps.envelope.keyId,
                createdAt: new Date(),
              },
            });
        }
      }
      if (patch.keyless !== undefined) {
        updates.keyless = patch.keyless;
        if (patch.keyless === true) {
          // Keyless is atomic: a stored credential must never ride along, or
          // the probe would still send it as Authorization.
          await tx
            .delete(encryptedSecrets)
            .where(eq(encryptedSecrets.providerConnectionId, providerId));
        }
      }
      await tx
        .update(providerConnections)
        .set(updates)
        .where(eq(providerConnections.id, providerId));
    });
    const found = await getProviderWithSecret(
      deps.db,
      adminPrincipal,
      providerId,
    );
    return c.json(toProviderSummary(found!.provider, found!.secret !== null));
  });

  app.post("/providers/:id/test", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const providerId = c.req.param("id");
    const found = await getProviderWithSecret(
      deps.db,
      adminPrincipal,
      providerId,
    );
    if (!found)
      return httpError(c, 404, "PROVIDER_NOT_FOUND", "Provider not found.");
    const { provider, secret } = found;
    const checkedAt = new Date();
    const startedAt = Date.now();
    const apiKey = await apiKeyOf(deps, secret, providerId);
    let result: { ok: boolean; message: string; errorCode: string | null };
    if (!apiKey && !provider.keyless) {
      // Only an explicit keyless provider may be probed without a key.
      result = {
        ok: false,
        message: "No API key is configured for this provider.",
        errorCode: "MISSING_CREDENTIAL",
      };
    } else {
      // Probe an explicit enabled model registered on this provider.
      const probeModelId = await withPrincipal(
        deps.db,
        adminPrincipal,
        async (tx) => {
          const rows = await tx
            .select({ modelId: modelsTable.modelId })
            .from(modelsTable)
            .where(
              and(
                eq(modelsTable.providerConnectionId, providerId),
                eq(modelsTable.enabled, true),
              ),
            )
            .limit(1);
          return rows[0]?.modelId ?? null;
        },
      );
      if (probeModelId === null) {
        result = {
          ok: false,
          message: "Add an enabled model to this provider before testing.",
          errorCode: "MODEL_REQUIRED",
        };
      } else {
        const ref: DiagnosticModelRef = {
          protocol: provider.protocol,
          providerName: provider.name,
          modelId: probeModelId,
          baseUrl: provider.baseUrl,
          allowPrivateNetwork: provider.allowPrivateNetwork,
          apiKey,
          timeoutMs: provider.timeoutMs,
          maxOutputTokens: 64,
        };
        try {
          const outcome = await runDiagnosticCompletion(ref, {
            signal: AbortSignal.timeout(provider.timeoutMs + 5_000),
            probeMode: true,
          });
          if (outcome.text.trim().length === 0) {
            // A probe that answers nothing is a failed probe, not a success.
            result = {
              ok: false,
              message: "The provider returned an empty response.",
              errorCode: "EMPTY_RESPONSE",
            };
          } else {
            result = {
              ok: true,
              message: "Provider reached and answered the probe.",
              errorCode: null,
            };
          }
        } catch (err) {
          if (
            err instanceof ProviderSecurityError ||
            err instanceof ProviderCallError
          ) {
            const errorCode =
              err instanceof ProviderSecurityError ||
              err.code === "NETWORK_POLICY"
                ? "DESTINATION_DENIED"
                : err.code;
            result = {
              ok: false,
              message: safeProbeMessage(errorCode),
              errorCode,
            };
          } else {
            throw err;
          }
        }
      }
    }
    const latencyMs = Date.now() - startedAt;
    const health = result.ok ? ("ok" as const) : ("failed" as const);
    await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      await tx
        .update(providerConnections)
        .set({
          health,
          lastTestAt: checkedAt,
          lastTestError: result.ok ? null : result.errorCode,
          updatedAt: new Date(),
        })
        .where(eq(providerConnections.id, providerId));
    });
    return c.json(
      providerTestResultSchema.parse({
        ok: result.ok,
        checkedAt: checkedAt.toISOString(),
        latencyMs,
        message: result.message,
        errorCode: result.errorCode,
      }),
    );
  });

  app.get("/providers/:id/model-catalog", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const providerId = c.req.param("id");
    const found = await getProviderWithSecret(
      deps.db,
      adminPrincipal,
      providerId,
    );
    if (!found)
      return httpError(c, 404, "PROVIDER_NOT_FOUND", "Provider not found.");
    const { provider, secret } = found;
    if (
      provider.protocol !== "openai_compatible" ||
      !isOpenRouterBaseUrl(provider.baseUrl ?? "")
    ) {
      return httpError(
        c,
        422,
        "MODEL_CATALOG_UNAVAILABLE",
        "Model catalog discovery is available for OpenRouter providers only.",
      );
    }
    const apiKey = await apiKeyOf(deps, secret, providerId);
    if (!apiKey) {
      return httpError(
        c,
        422,
        "MISSING_CREDENTIAL",
        "Set an OpenRouter API key before loading its model catalog.",
      );
    }
    try {
      const models = await fetchOpenRouterModelCatalog({
        baseUrl: provider.baseUrl!,
        apiKey,
        timeoutMs: provider.timeoutMs,
      });
      return c.json(providerModelCatalogSchema.parse(models));
    } catch (err) {
      if (err instanceof ProviderSecurityError) {
        return httpError(
          c,
          502,
          "MODEL_CATALOG_NETWORK_ERROR",
          "The OpenRouter model catalog request was blocked by network policy.",
        );
      }
      if (err instanceof OpenRouterCatalogError) {
        return httpError(c, 502, `MODEL_CATALOG_${err.code}`, err.message);
      }
      if (err instanceof DOMException && err.name === "TimeoutError") {
        return httpError(
          c,
          504,
          "MODEL_CATALOG_TIMEOUT",
          "Timed out while loading the OpenRouter model catalog.",
        );
      }
      throw err;
    }
  });

  app.post("/providers/:id/openrouter-login", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const providerId = c.req.param("id");
    const found = await getProviderWithSecret(
      deps.db,
      adminPrincipal,
      providerId,
    );
    if (!found)
      return httpError(c, 404, "PROVIDER_NOT_FOUND", "Provider not found.");
    if (
      found.provider.protocol !== "openai_compatible" ||
      !isOpenRouterBaseUrl(found.provider.baseUrl ?? "")
    ) {
      return httpError(
        c,
        422,
        "OPENROUTER_LOGIN_UNAVAILABLE",
        "Pi OpenRouter sign-in is available for OpenRouter providers only.",
      );
    }
    if (!deps.envelope) {
      return httpError(
        c,
        500,
        "MISSING_ENCRYPTION_KEY",
        "Encryption key is not configured.",
      );
    }
    try {
      return c.json(
        openRouterLoginStartSchema.parse(
          await beginOpenRouterLogin(adminPrincipal.id, providerId),
        ),
      );
    } catch {
      return httpError(
        c,
        503,
        "OPENROUTER_LOGIN_FAILED",
        "Could not start OpenRouter sign-in. Try again.",
      );
    }
  });

  app.post("/providers/:id/openrouter-login/:loginId", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const providerId = c.req.param("id");
    const loginId = c.req.param("loginId");
    const body = await parseBody(c, openRouterLoginInputSchema);
    if (!body.ok) return body.response;
    const found = await getProviderWithSecret(
      deps.db,
      adminPrincipal,
      providerId,
    );
    if (!found)
      return httpError(c, 404, "PROVIDER_NOT_FOUND", "Provider not found.");
    if (
      found.provider.protocol !== "openai_compatible" ||
      !isOpenRouterBaseUrl(found.provider.baseUrl ?? "")
    ) {
      return httpError(
        c,
        422,
        "OPENROUTER_LOGIN_UNAVAILABLE",
        "Pi OpenRouter sign-in is available for OpenRouter providers only.",
      );
    }
    const envelope = deps.envelope;
    if (!envelope) {
      return httpError(
        c,
        500,
        "MISSING_ENCRYPTION_KEY",
        "Encryption key is not configured.",
      );
    }
    let apiKey: string;
    try {
      apiKey = await completeOpenRouterLogin({
        loginId,
        adminId: adminPrincipal.id,
        providerId,
        authorizationCode: body.value.authorizationCode,
      });
    } catch {
      return httpError(
        c,
        400,
        "OPENROUTER_LOGIN_FAILED",
        "OpenRouter sign-in failed or expired. Start again.",
      );
    }
    const payload = envelope.seal(apiKey, SECRET_CONTEXT(providerId));
    await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      await tx
        .insert(encryptedSecrets)
        .values({
          providerConnectionId: providerId,
          kind: "api_key",
          keyIdentifier: envelope.keyId,
          payload,
        })
        .onConflictDoUpdate({
          target: [
            encryptedSecrets.providerConnectionId,
            encryptedSecrets.kind,
          ],
          set: {
            payload,
            keyIdentifier: envelope.keyId,
            createdAt: new Date(),
          },
        });
      await tx
        .update(providerConnections)
        .set({
          keyless: false,
          health: "unknown",
          lastTestAt: null,
          lastTestError: null,
          updatedAt: new Date(),
        })
        .where(eq(providerConnections.id, providerId));
    });
    const updated = await getProviderWithSecret(
      deps.db,
      adminPrincipal,
      providerId,
    );
    return c.json(toProviderSummary(updated!.provider, true));
  });

  app.delete("/providers/:id/openrouter-login/:loginId", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const cancelled = cancelOpenRouterLogin({
      loginId: c.req.param("loginId"),
      adminId: adminPrincipal.id,
      providerId: c.req.param("id"),
    });
    return c.json({ cancelled });
  });

  // ---- models --------------------------------------------------------------

  app.get("/models", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const rows = await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      const result = await tx
        .select()
        .from(modelsTable)
        .orderBy(desc(modelsTable.createdAt));
      return result.map((m) =>
        modelSummarySchema.parse({
          id: m.id,
          providerId: m.providerConnectionId,
          modelId: m.modelId,
          displayName: m.displayName,
          capabilities: m.capabilities,
          contextLimit: m.contextLimit,
          outputLimit: m.outputLimit,
          enabled: m.enabled,
          probedCapabilities: m.probedCapabilities ?? null,
        }),
      );
    });
    return c.json(rows);
  });

  app.post("/models", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const body = await parseBody(c, modelInputSchema);
    if (!body.ok) return body.response;
    const input = body.value;
    const id = randomUUID();
    await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      const provider = await tx
        .select()
        .from(providerConnections)
        .where(eq(providerConnections.id, input.providerId))
        .limit(1);
      if (!provider[0])
        throw new ApiError(
          422,
          "MODEL_PROVIDER_NOT_FOUND",
          "Provider does not exist.",
        );
      try {
        await tx.insert(modelsTable).values({
          id,
          providerConnectionId: input.providerId,
          modelId: input.modelId,
          displayName: input.displayName,
          capabilities: input.capabilities,
          contextLimit: input.contextLimit,
          outputLimit: input.outputLimit,
          enabled: input.enabled,
        });
      } catch (err) {
        if (isPgUniqueViolation(err)) {
          throw new ApiError(
            409,
            "MODEL_EXISTS",
            "This provider already has a model with that identifier.",
          );
        }
        throw err;
      }
    });
    const rows = await withPrincipal(deps.db, adminPrincipal, async (tx) =>
      tx.select().from(modelsTable).where(eq(modelsTable.id, id)).limit(1),
    );
    const m = rows[0];
    if (!m)
      throw new ApiError(500, "INTERNAL_ERROR", "Model was not persisted.");
    return c.json(
      modelSummarySchema.parse({
        id: m.id,
        providerId: m.providerConnectionId,
        modelId: m.modelId,
        displayName: m.displayName,
        capabilities: m.capabilities,
        contextLimit: m.contextLimit,
        outputLimit: m.outputLimit,
        enabled: m.enabled,
        probedCapabilities: null,
      }),
      201,
    );
  });

  // ---- capability routing ---------------------------------------------------
  const ALL_ROLES: CapabilityRole[] = [
    "general_reasoning",
    "document_generation",
    "margin_tutoring",
    "socratic_tutoring",
    "structured_assessment",
    "vision",
    "speech_to_text",
    "ocr",
  ];
  /**
   * Roles with a shipped implementation (a worker code path plus admin UI
   * controls). One shared predicate for GET and PUT so the two can never
   * disagree; roles outside this set fail safe as unrouted/unavailable.
   */
  const IMPLEMENTED_ROLES: ReadonlySet<CapabilityRole> = new Set([
    "general_reasoning",
    "document_generation",
    "margin_tutoring",
    "speech_to_text",
  ]);
  const isImplementedRole = (role: CapabilityRole): boolean =>
    IMPLEMENTED_ROLES.has(role);
  /** Input modalities each role requires from a routed model. */
  const ROLE_MODALITIES: Record<
    CapabilityRole,
    readonly ("text" | "image" | "audio")[]
  > = {
    general_reasoning: ["text"],
    document_generation: ["text"],
    margin_tutoring: ["text"],
    socratic_tutoring: ["text"],
    structured_assessment: ["text"],
    vision: ["text", "image"],
    // Speech-to-text needs an explicit audio-capable model; a plain text
    // model is never implied to be a transcriber.
    speech_to_text: ["audio"],
    ocr: ["text", "image"],
  };

  app.get("/routes", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const rows = await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      const result = await tx
        .select({ route: roleRoutes, modelName: modelsTable.displayName })
        .from(roleRoutes)
        .leftJoin(modelsTable, eq(modelsTable.id, roleRoutes.modelId));
      const byRole = new Map(result.map((r) => [r.route.role, r]));
      return ALL_ROLES.map((role) => {
        const row = byRole.get(role);
        return routeSummarySchema.parse({
          role,
          modelId: row ? row.route.modelId : null,
          modelName: row ? row.modelName : null,
          implemented: isImplementedRole(role),
        });
      });
    });
    return c.json(rows);
  });

  app.put("/routes/:capability", async (c) => {
    const adminPrincipal = adminPrincipalOf(c);
    const roleParam = c.req.param("capability");
    const role = capabilityRoleSchema.safeParse(roleParam);
    if (!role.success) {
      return httpError(
        c,
        422,
        "UNSUPPORTED_CAPABILITY",
        `Capability '${roleParam}' is not a known role; supported roles: ${ALL_ROLES.join(", ")}.`,
      );
    }
    const body = await parseBody(c, routeInputSchema);
    if (!body.ok) return body.response;
    const { modelId } = body.value;
    await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      if (modelId !== null) {
        const model = await tx
          .select()
          .from(modelsTable)
          .where(eq(modelsTable.id, modelId))
          .limit(1);
        if (!model[0])
          throw new ApiError(422, "MODEL_NOT_FOUND", "Model does not exist.");
        const targetModel = model[0];
        if (!targetModel.enabled) {
          throw new ApiError(
            422,
            "MODEL_DISABLED",
            "The model is disabled; enable it before routing to it.",
          );
        }
        const missing = ROLE_MODALITIES[role.data].filter(
          (modality) => !targetModel.capabilities[modality],
        );
        if (missing.length > 0) {
          throw new ApiError(
            422,
            "MODEL_MODALITY_MISMATCH",
            `The ${role.data} role needs the ${missing.join("+")} modality, which the model does not declare.`,
          );
        }
        const provider = await tx
          .select()
          .from(providerConnections)
          .where(eq(providerConnections.id, model[0].providerConnectionId))
          .limit(1);
        if (!provider[0]?.enabled) {
          throw new ApiError(
            422,
            "PROVIDER_DISABLED",
            "The model belongs to a disabled provider.",
          );
        }
      }
      await tx
        .insert(roleRoutes)
        .values({
          role: role.data,
          modelId,
          updatedAt: new Date(),
          updatedBy: adminPrincipal.id,
        })
        .onConflictDoUpdate({
          target: roleRoutes.role,
          set: { modelId, updatedAt: new Date(), updatedBy: adminPrincipal.id },
        });
    });
    const rows = await withPrincipal(deps.db, adminPrincipal, async (tx) => {
      const result = await tx
        .select({ route: roleRoutes, modelName: modelsTable.displayName })
        .from(roleRoutes)
        .leftJoin(modelsTable, eq(modelsTable.id, roleRoutes.modelId))
        .where(eq(roleRoutes.role, role.data));
      return result[0];
    });
    return c.json(
      routeSummarySchema.parse({
        role: role.data,
        modelId: rows ? rows.route.modelId : null,
        modelName: rows ? rows.modelName : null,
        implemented: isImplementedRole(role.data),
      }),
    );
  });

  return app;
}

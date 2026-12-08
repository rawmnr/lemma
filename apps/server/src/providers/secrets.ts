import { eq } from "drizzle-orm";
import type { CapabilityRole } from "@lemma/contracts";
import {
  encryptedSecrets,
  models as modelsTable,
  providerConnections,
  roleRoutes,
} from "../db/domain-schema.js";
import type { AppDb } from "../db/pool.js";
import {
  withPrincipal,
  SYSTEM_ADMIN,
  type Principal,
} from "../db/principal.js";

/**
 * Shared provider credential helpers. The envelope context binds a sealed API
 * key to exactly one provider connection, so a secret can never be replayed
 * against a different provider row.
 */
export const providerSecretContext = (providerId: string): string =>
  `lemma:v1:provider-secret:${providerId}:api_key`;

export type RoutedModelConfig = {
  model: typeof modelsTable.$inferSelect;
  provider: typeof providerConnections.$inferSelect;
  secret: typeof encryptedSecrets.$inferSelect | null;
};

export type RoutedModelResolution =
  | { kind: "ok"; config: RoutedModelConfig }
  | { kind: "missing"; what: "route" | "model" | "provider" };

/**
 * Resolves a capability role to its routed model, provider connection and
 * stored secret in one read. Instance configuration is read with the system
 * admin principal (same as the worker); per-learner authorization happens
 * separately on the learner's own data.
 */
export async function resolveRoutedModel(
  db: AppDb,
  role: CapabilityRole,
  principal: Principal = SYSTEM_ADMIN,
): Promise<RoutedModelResolution> {
  return withPrincipal(db, principal, async (tx) => {
    const routes = await tx
      .select()
      .from(roleRoutes)
      .where(eq(roleRoutes.role, role))
      .limit(1);
    const modelId = routes[0]?.modelId ?? null;
    if (!modelId) return { kind: "missing", what: "route" };
    const model = await tx
      .select()
      .from(modelsTable)
      .where(eq(modelsTable.id, modelId))
      .limit(1);
    if (!model[0]) return { kind: "missing", what: "model" };
    const provider = await tx
      .select()
      .from(providerConnections)
      .where(eq(providerConnections.id, model[0].providerConnectionId))
      .limit(1);
    if (!provider[0]) return { kind: "missing", what: "provider" };
    const secret = await tx
      .select()
      .from(encryptedSecrets)
      .where(
        eq(
          encryptedSecrets.providerConnectionId,
          model[0].providerConnectionId,
        ),
      )
      .limit(1);
    return {
      kind: "ok",
      config: {
        model: model[0],
        provider: provider[0],
        secret: secret[0] ?? null,
      },
    };
  });
}

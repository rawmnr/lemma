import type {
  AccountSummary,
  CapabilityRole,
  ModelSummary,
  ProviderInput,
  ProviderPatch,
  ProviderSummary,
  ProviderTestResult,
  Role,
  RouteSummary,
  RunDetail,
  RunStatus,
  RunSummary,
  UserIdentity,
} from "@lemma/contracts";

export type {
  AccountSummary,
  CapabilityRole,
  ModelSummary,
  ProviderInput,
  ProviderPatch,
  ProviderSummary,
  ProviderTestResult,
  Role,
  RouteSummary,
  RunDetail,
  RunStatus,
  RunSummary,
  UserIdentity,
};

export type Me = UserIdentity;
export type AdminUser = AccountSummary;

export interface HealthProvider {
  id: string;
  name?: string;
  ok?: boolean;
  status?: string;
  latencyMs?: number;
}

/** GET /api/admin/health — contract unspecified; rendered tolerantly. */
export interface HealthStatus {
  status?: string;
  ok?: boolean;
  checkedAt?: string;
  providers?: HealthProvider[];
}

export const CAPABILITY_LABELS: Record<CapabilityRole, string> = {
  general_reasoning: "General reasoning",
  document_generation: "Document generation",
  margin_tutoring: "Margin tutoring",
  socratic_tutoring: "Socratic tutoring",
  structured_assessment: "Structured assessment",
  vision: "Vision",
  speech_to_text: "Speech to text",
  ocr: "OCR",
};

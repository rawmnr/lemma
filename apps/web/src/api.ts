import {
  atlasDomainPageSchema,
  atlasSearchPageSchema,
  graphConceptDetailSchema,
  graphDomainDetailSchema,
  graphMembershipResultSchema,
  graphNeighborPageSchema,
  graphSkillDetailSchema,
  masteryBatchResultSchema,
  masteryMutationResultSchema,
  masteryObservationPageSchema,
  masteryProjectionSchema,
} from "@lemma/contracts";
import type {
  AccountCreateInput,
  AskInteraction,
  CapabilityRole,
  ContextualAskRequest,
  DocumentDraft,
  DocumentSummary,
  GraphNeighborKind,
  GraphSearchKind,
  InkAnnotationAckResponse,
  InkAnnotationOpRequest,
  InkAnnotationPage,
  MasteryCorrectionInput,
  MemoryDocument,
  MemoryDocumentKind,
  MemoryMutationResult,
  MemoryRevisionPage,
  MemorySnapshot,
  ModelInput,
  ModelSummary,
  OnboardingStartResult,
  OnboardingState,
  PasswordResetInput,
  ProviderModelCatalogOption,
  ProviderSummary,
  PublishedDocument,
  RouteInput,
  RunDetail,
  RunStatus,
  RunSummary,
  ConversationSubject,
  StartConversationRequest,
  SttAnchor,
  SttStatus,
  SubjectConversationPage,
  TranscriptionResult,
  TutorConversation,
  TutorConversationDetail,
} from "@lemma/contracts";
import type {
  AdminUser,
  HealthStatus,
  Me,
  ProviderInput,
  ProviderPatch,
  ProviderTestResult,
  RouteSummary,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  constructor(
    status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function buildHeaders(init: RequestInit): Headers {
  const headers = new Headers(init.headers);
  if (init.body != null && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      credentials: "include",
      headers: buildHeaders(init),
    });
  } catch (err) {
    throw new ApiError(0, err instanceof Error ? err.message : "Network error");
  }
  if (!res.ok) {
    let message = `Request failed (${res.status} ${res.statusText})`;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      code = body?.error;
      message = body?.message ?? code ?? message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message, code);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const TERMINAL_STATUSES: Partial<Record<RunStatus, true>> = {
  succeeded: true,
  failed: true,
  cancelled: true,
};

/** True when the run will no longer change state and polling should stop. */
export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES[status] === true;
}

type StatusKind = "neutral" | "active" | "success" | "failure" | "cancelled";

export function runStatusKind(status: RunStatus): StatusKind {
  switch (status) {
    case "queued":
    case "running":
    case "cancellation_requested":
      return "active";
    case "succeeded":
      return "success";
    case "failed":
      return "failure";
    case "cancelled":
      return "cancelled";
  }
}

export const RUN_STATUS_LABELS: Record<RunStatus, string> = {
  queued: "Queued",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  cancellation_requested: "Cancelling…",
  cancelled: "Cancelled",
};

export function runStatusLabel(status: RunStatus): string {
  return RUN_STATUS_LABELS[status];
}

/** The diagnostic is cancelable while the server may still accept a request. */
export function isCancelable(status: RunStatus): boolean {
  return status === "queued" || status === "running";
}

export const authApi = {
  getSession: () => request<unknown>("/api/auth/get-session"),
  signInEmail: (email: string, password: string) =>
    request<unknown>("/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    }),
  signOut: () => request<unknown>("/api/auth/sign-out", { method: "POST" }),
};

export const meApi = {
  get: (signal?: AbortSignal) =>
    request<Me>("/api/me", { signal: signal ?? null }),
};

export type RunType = RunSummary["runType"];

export const runsApi = {
  list: (
    opts?: { type?: RunType; status?: RunStatus },
    signal?: AbortSignal,
  ) => {
    const query = new URLSearchParams();
    if (opts?.type) query.set("type", opts.type);
    if (opts?.status) query.set("status", opts.status);
    return request<RunSummary[]>(`/api/runs${query.size ? `?${query}` : ""}`, {
      signal: signal ?? null,
    });
  },
  submit: (idempotencyKey: string) =>
    request<RunSummary>("/api/runs", {
      method: "POST",
      body: JSON.stringify({ idempotencyKey }),
    }),
  submitDocumentGeneration: (idempotencyKey: string, prompt: string) =>
    request<RunDetail>("/api/runs/document-generation", {
      method: "POST",
      body: JSON.stringify({ idempotencyKey, prompt }),
    }),
  detail: (id: string, signal?: AbortSignal) =>
    request<RunDetail>(`/api/runs/${id}`, { signal: signal ?? null }),
  cancel: (id: string) =>
    request<RunDetail>(`/api/runs/${id}/cancel`, { method: "POST" }),
  /** P2.0-D4: explicit bounded, idempotent retry of a failed reflection run. */
  retry: (id: string, idempotencyKey: string) =>
    request<RunDetail>(`/api/runs/${id}/retry`, {
      method: "POST",
      body: JSON.stringify({ idempotencyKey }),
    }),
};

export const documentsApi = {
  list: () => request<DocumentSummary[]>("/api/documents"),
  get: (id: string) => request<PublishedDocument>(`/api/documents/${id}`),
  draft: (runId: string) =>
    request<DocumentDraft>(`/api/documents/drafts/${runId}`),
  publish: (runId: string) =>
    request<PublishedDocument>(`/api/documents/drafts/${runId}/publish`, {
      method: "POST",
    }),
  discard: (runId: string) =>
    request<void>(`/api/documents/drafts/${runId}/discard`, {
      method: "POST",
    }),
};

export const askApi = {
  submit: (body: ContextualAskRequest) =>
    request<AskInteraction>("/api/ask", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /**
   * P2.0-E: submits a turn of a global conversation (onboarding/learning).
   * The server returns the global turn shape for anchor-less requests.
   */
  submitGlobalTurn: (
    body: {
      idempotencyKey: string;
      conversationId: string;
      intent: "onboarding" | "learning";
      question: string;
    },
    signal?: AbortSignal,
  ) =>
    request<unknown>("/api/ask", {
      method: "POST",
      body: JSON.stringify(body),
      signal: signal ?? null,
    }),
  markedBlockIds: (documentId: string, revisionId: string) =>
    request<string[]>(
      `/api/ask/marked-blocks?documentId=${encodeURIComponent(documentId)}&revisionId=${encodeURIComponent(revisionId)}`,
    ),
  interactions: (documentId: string, revisionId: string, blockId: string) =>
    request<AskInteraction[]>(
      `/api/ask/interactions?documentId=${encodeURIComponent(documentId)}&revisionId=${encodeURIComponent(revisionId)}&blockId=${encodeURIComponent(blockId)}`,
    ),
  startConversation: (body: StartConversationRequest) =>
    request<TutorConversation>("/api/ask/conversations", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  conversations: (documentId: string, revisionId: string, blockId: string) =>
    request<TutorConversation[]>(
      `/api/ask/conversations?documentId=${encodeURIComponent(documentId)}&revisionId=${encodeURIComponent(revisionId)}&blockId=${encodeURIComponent(blockId)}`,
    ),
  /** P2.0-E: the owner's global conversations (onboarding + learning). */
  globalConversations: (signal?: AbortSignal) =>
    request<TutorConversation[]>("/api/ask/conversations?kind=global", {
      signal: signal ?? null,
    }),
  /**
   * P2.0-F: one page of the owner's global conversations attached to one
   * Atlas entity (typed subject), newest activity first, keyset-paginated on
   * (updated_at, id) via `before`.
   */
  subjectConversations: (
    subjectKind: "domain" | "concept" | "skill",
    subjectId: string,
    before?: string | null,
    limit?: number,
  ) => {
    const params = new URLSearchParams({
      kind: "subject",
      subjectKind,
      subjectId,
    });
    if (before) params.set("before", before);
    if (limit !== undefined) params.set("limit", String(limit));
    return request<SubjectConversationPage>(
      `/api/ask/conversations?${params.toString()}`,
    );
  },
  conversationDetail: (id: string) =>
    request<TutorConversationDetail>(`/api/ask/conversations/${id}`),
};

/** P2.0-E: conversational onboarding state and lifecycle. */
export const onboardingApi = {
  get: () => request<OnboardingState>("/api/onboarding"),
  start: () =>
    request<OnboardingStartResult>("/api/onboarding/start", {
      method: "POST",
    }),
  /**
   * P2.0-E R5: deliberate recovery — a fresh onboarding conversation,
   * repointing the active state; the previous conversation is preserved.
   */
  restart: () =>
    request<OnboardingStartResult>("/api/onboarding/restart", {
      method: "POST",
    }),
  skip: () =>
    request<OnboardingState>("/api/onboarding/skip", { method: "POST" }),
  complete: () =>
    request<OnboardingState>("/api/onboarding/complete", { method: "POST" }),
  /**
   * P2.0-F: starts a learning conversation, optionally attached to one of the
   * learner's Atlas entities via its typed subject (the Atlas CTA sends the
   * real entity id; the server verifies existence and ownership).
   */
  startLearningConversation: (
    body?: { subject?: ConversationSubject },
    signal?: AbortSignal,
  ) =>
    request<TutorConversation>("/api/onboarding/learning-conversation", {
      method: "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ?? null,
    }),
};

type PageQuery = { after?: string | null; limit?: number };

function appendPage(params: URLSearchParams, query?: PageQuery) {
  if (query?.after) params.set("after", query.after);
  if (query?.limit !== undefined) params.set("limit", String(query.limit));
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

export const graphApi = {
  listDomains: (query?: PageQuery & { parentId?: string | null }) => {
    const params = new URLSearchParams();
    if (query?.parentId) params.set("parentId", query.parentId);
    return request<unknown>(
      `/api/graph/domains${appendPage(params, query)}`,
    ).then(atlasDomainPageSchema.parse);
  },
  getDomain: (id: string) =>
    request<unknown>(`/api/graph/domains/${id}`).then(
      graphDomainDetailSchema.parse,
    ),
  getConcept: (id: string) =>
    request<unknown>(`/api/graph/concepts/${id}`).then(
      graphConceptDetailSchema.parse,
    ),
  getSkill: (id: string) =>
    request<unknown>(`/api/graph/skills/${id}`).then(
      graphSkillDetailSchema.parse,
    ),
  search: (kind: GraphSearchKind, q: string, query: PageQuery) =>
    request<unknown>(
      `/api/graph/search${appendPage(new URLSearchParams({ kind, q }), query)}`,
    ).then(atlasSearchPageSchema.parse),
  /** P2.0-F2a: one bounded page of one relation collection of one entity. */
  neighbors: (kind: GraphNeighborKind, id: string, query?: PageQuery) =>
    request<unknown>(
      `/api/graph/neighbors/${kind}/${id}${appendPage(new URLSearchParams(), query)}`,
    ).then(graphNeighborPageSchema.parse),
  /** P2.0-F2a: verify one direct relationship for a contextual breadcrumb. */
  membership: (
    query:
      | { kind: "domain_parent"; domainId: string; parentId: string }
      | { kind: "domain_concept"; domainId: string; conceptId: string }
      | { kind: "concept_skill"; conceptId: string; skillId: string },
  ) => {
    const params = new URLSearchParams();
    params.set("kind", query.kind);
    for (const [key, value] of Object.entries(query)) {
      if (key !== "kind") params.set(key, value);
    }
    return request<unknown>(`/api/graph/membership?${params}`).then(
      graphMembershipResultSchema.parse,
    );
  },
};

/** P2.0-B mastery read surface + the learner's explicit correction route. */
export const masteryApi = {
  get: (skillId: string) =>
    request<unknown>(`/api/mastery/skills/${skillId}`).then(
      masteryProjectionSchema.parse,
    ),
  batch: (ids: readonly string[]) =>
    request<unknown>(
      `/api/mastery/skills?${new URLSearchParams({ ids: ids.join(",") })}`,
    ).then(masteryBatchResultSchema.parse),
  observations: (skillId: string, query: PageQuery) =>
    request<unknown>(
      `/api/mastery/skills/${skillId}/observations${appendPage(new URLSearchParams(), query)}`,
    ).then(masteryObservationPageSchema.parse),
  correct: async (skillId: string, body: MasteryCorrectionInput) => {
    const controller = new AbortController();
    let deadline: number | undefined;
    // Bound the entire correction, including a stalled response body. Expire
    // before aborting so any racing HTTP status cannot masquerade as proof
    // that the server rejected the write. Older WebViews support this timer.
    const expiry = new Promise<never>((_, reject) => {
      deadline = window.setTimeout(() => {
        reject(
          new ApiError(
            0,
            "Correction acknowledgement timed out.",
            "REQUEST_TIMEOUT",
          ),
        );
        controller.abort();
      }, 15_000);
    });
    try {
      const result = await Promise.race([
        request<unknown>(`/api/mastery/skills/${skillId}/corrections`, {
          method: "POST",
          body: JSON.stringify(body),
          signal: controller.signal,
        }),
        expiry,
      ]);
      return masteryMutationResultSchema.parse(result);
    } finally {
      window.clearTimeout(deadline);
    }
  },
};

/** P2.0-C personal memory (USER.md / SOUL.md) read + learner edit surface. */
export const memoryApi = {
  snapshot: () => request<MemorySnapshot>("/api/memory"),
  get: (kind: MemoryDocumentKind) =>
    request<MemoryDocument>(`/api/memory/${kind}`),
  update: (
    kind: MemoryDocumentKind,
    body: { content: string; expectedRevision: number; idempotencyKey: string },
  ) =>
    request<MemoryMutationResult>(`/api/memory/${kind}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  revisions: (kind: MemoryDocumentKind, limit = 25) =>
    request<MemoryRevisionPage>(`/api/memory/${kind}/revisions?limit=${limit}`),
};

export const sttApi = {
  status: () => request<SttStatus>("/api/stt/status"),
  /** Uploads one recording for transcription; the anchor is validated server-side. */
  transcribe: (anchor: SttAnchor, blob: Blob, signal?: AbortSignal) => {
    const query =
      `documentId=${encodeURIComponent(anchor.documentId)}` +
      `&revisionId=${encodeURIComponent(anchor.revisionId)}` +
      `&blockId=${encodeURIComponent(anchor.blockId)}`;
    return request<TranscriptionResult>(`/api/stt/transcribe?${query}`, {
      method: "POST",
      body: blob,
      signal: signal ?? null,
      headers: {
        "Content-Type": blob.type || "application/octet-stream",
      },
    });
  },
};

/**
 * P1.2-D1 v2 annotation synchronization endpoints. The WebView is only a
 * stateless transport for native-frozen operations: requests go out with the
 * Better Auth session cookies, responses return to the originating native
 * operation, and nothing is persisted here.
 */
export const inkApi = {
  /** Submits one idempotent, fingerprinted batch of frozen annotation operations. */
  submitOps: (body: InkAnnotationOpRequest) =>
    request<InkAnnotationAckResponse>("/api/ink/operations", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  /** One page of one revision's annotations (tombstones included), keyset-paginated. */
  listAnnotations: (query: {
    documentId: string;
    revisionId: string;
    layoutId: string;
    pageId: string;
    after?: string | null;
    limit?: number;
  }) => {
    const params = new URLSearchParams({
      documentId: query.documentId,
      revisionId: query.revisionId,
      layoutId: query.layoutId,
      pageId: query.pageId,
    });
    if (query.after) params.set("after", query.after);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    return request<InkAnnotationPage>(`/api/ink/annotations?${params}`);
  },
};

export const adminApi = {
  listUsers: () => request<AdminUser[]>("/api/admin/users"),
  createUser: (body: AccountCreateInput) =>
    request<AdminUser>("/api/admin/users", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  disableUser: (id: string) =>
    request<unknown>(`/api/admin/users/${id}/disable`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  resetPassword: (id: string, body: PasswordResetInput) =>
    request<unknown>(`/api/admin/users/${id}/reset-password`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  listProviders: () => request<ProviderSummary[]>("/api/admin/providers"),
  createProvider: (body: ProviderInput) =>
    request<ProviderSummary>("/api/admin/providers", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  patchProvider: (id: string, body: ProviderPatch) =>
    request<ProviderSummary>(`/api/admin/providers/${id}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  testProvider: (id: string) =>
    request<ProviderTestResult>(`/api/admin/providers/${id}/test`, {
      method: "POST",
    }),

  listModels: () => request<ModelSummary[]>("/api/admin/models"),
  listProviderModelCatalog: (id: string, signal?: AbortSignal) =>
    request<ProviderModelCatalogOption[]>(
      `/api/admin/providers/${id}/model-catalog`,
      signal ? { signal } : {},
    ),
  createModel: (body: ModelInput) =>
    request<ModelSummary>("/api/admin/models", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  listRoutes: () => request<RouteSummary[]>("/api/admin/routes"),
  setRoute: (role: CapabilityRole, modelId: RouteInput["modelId"]) =>
    request<RouteSummary>(`/api/admin/routes/${role}`, {
      method: "PUT",
      body: JSON.stringify({ modelId }),
    }),

  health: () => request<HealthStatus>("/api/admin/health"),
};

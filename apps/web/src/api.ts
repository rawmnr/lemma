import {
  inkAnnotationAckResponseSchema,
  inkAnnotationOpRequestSchema,
  inkAnnotationPageSchema,
} from "@lemma/contracts";
import type {
  AccountCreateInput,
  AskInteraction,
  CapabilityRole,
  ContextualAskRequest,
  DocumentDraft,
  DocumentSummary,
  InkAnnotationAck,
  InkAnnotationOp,
  InkAnnotationPage,
  ModelInput,
  ModelSummary,
  PasswordResetInput,
  ProviderSummary,
  PublishedDocument,
  RouteInput,
  RunDetail,
  RunStatus,
  RunSummary,
  StartConversationRequest,
  SttAnchor,
  SttStatus,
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
  constructor(status: number, message: string) {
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
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      message = body?.message ?? body?.error ?? message;
    } catch {
      /* non-JSON error body */
    }
    throw new ApiError(res.status, message);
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
  get: () => request<Me>("/api/me"),
};

export type RunType = RunSummary["runType"];

export const runsApi = {
  list: (opts?: { type?: RunType }) => {
    const query = opts?.type ? `?type=${encodeURIComponent(opts.type)}` : "";
    return request<RunSummary[]>(`/api/runs${query}`);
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
  detail: (id: string) => request<RunDetail>(`/api/runs/${id}`),
  cancel: (id: string) =>
    request<RunDetail>(`/api/runs/${id}/cancel`, { method: "POST" }),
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

export const inkApi = {
  /** Submits one idempotent operation batch; acks come back per operation. */
  submit: async (ops: InkAnnotationOp[]): Promise<InkAnnotationAck[]> => {
    const body = inkAnnotationOpRequestSchema.parse({ ops });
    const response = await request<unknown>("/api/ink/operations", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return inkAnnotationAckResponseSchema.parse(response).acks;
  },
  /**
   * One page of one immutable revision (tombstones included). Callers follow
   * `nextAfter` until it is null: a page is bounded, never silently truncated.
   */
  listPage: async (
    scope: {
      documentId: string;
      revisionId: string;
      layoutId: string;
      pageId: string;
    },
    after: string | null = null,
  ): Promise<InkAnnotationPage> => {
    const query = new URLSearchParams({
      documentId: scope.documentId,
      revisionId: scope.revisionId,
      layoutId: scope.layoutId,
      pageId: scope.pageId,
    });
    if (after !== null) query.set("after", after);
    const response = await request<unknown>(`/api/ink/annotations?${query}`);
    return inkAnnotationPageSchema.parse(response);
  },
};

export const askApi = {
  submit: (body: ContextualAskRequest) =>
    request<AskInteraction>("/api/ask", {
      method: "POST",
      body: JSON.stringify(body),
    }),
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
  conversationDetail: (id: string) =>
    request<TutorConversationDetail>(`/api/ask/conversations/${id}`),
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

export const adminApi = {
  listUsers: () => request<AdminUser[]>("/api/admin/users"),
  createUser: (body: AccountCreateInput) =>
    request<AdminUser>("/api/admin/users", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  disableUser: (id: string) =>
    request<unknown>(`/api/admin/users/${id}/disable`, { method: "POST" }),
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

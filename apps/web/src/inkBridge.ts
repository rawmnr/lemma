/**
 * Typed bridge between the web reader and the native ink overlay of the
 * Android reader shell (P1.2-C, experimental).
 *
 * The shell injects `window.lemmaInk` (a WebMessageListener port) only into
 * frames whose origin is exactly the configured server origin. There is no
 * unrestricted JavaScript bridge: this module can only post the versioned,
 * validated envelopes below, and the native side parses them through
 * InkMessages.parseIn (apps/android/reader/src/main/java/org/lemma/app/InkMessages.kt).
 *
 * Outside the Android shell (desktop browser) `window.lemmaInk` is absent and
 * every function here is a no-op.
 */

export interface LemmaInkPort {
  postMessage(message: string): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: MessageEvent) => void,
  ): void;
}

declare global {
  interface Window {
    lemmaInk?: LemmaInkPort;
  }
}

const VERSION = 1;
const MAX_BLOCKS = 512;
const MAX_MESSAGE_CHARS = 256 * 1024;

export interface InkBlockMsg {
  id: string;
  text: string;
  /** Page-normalized [left, top, right, bottom] in 0..1. */
  box: [number, number, number, number];
}

export type InkInMessage =
  | {
      v: 1;
      type: "hello";
      accountId: string | null;
      documentId: string;
      revisionId: string;
      /** Experimental remote annotation sync flag (P1.2-D1 v2); default off. */
      syncEnabled?: boolean;
    }
  | {
      v: 1;
      type: "page";
      layoutId: string;
      pageId: string;
      viewportW: number;
      viewportH: number;
      /** Page element rect in viewport-relative CSS px (getBoundingClientRect: scroll included). */
      page: [number, number, number, number];
      scrollX: number;
      scrollY: number;
      blocks: InkBlockMsg[];
    }
  | { v: 1; type: "leave" }
  | { v: 1; type: "clear" }
  | { v: 1; type: "panel"; open: boolean }
  | { v: 1; type: "logout"; accountId?: string | null }
  | {
      v: 1;
      type: "syncResponse";
      reqId: string;
      ok: boolean;
      /** Server response body (`{"acks":[…]}` or a restore chunk); null on transport failure. */
      body?: string | null;
    }
  | { v: 1; type: "syncRetry" };

export type InkOutMessage =
  | { v: 1; type: "ready"; onyxAvailable: boolean }
  | { v: 1; type: "pageAccepted"; page: string }
  | { v: 1; type: "selection"; blocks: string[]; strokes: number }
  | { v: 1; type: "inkState"; enabled: boolean; reason: string | null }
  | { v: 1; type: "error"; message: string }
  | {
      v: 1;
      type: "syncRequest";
      reqId: string;
      /** "submitOps" (body `{"ops":[…]}`) or "fetchPage" (body the page query). */
      kind: "submitOps" | "fetchPage";
      body: string;
    }
  | {
      v: 1;
      type: "syncStatus";
      page: string | null;
      state: string;
      message: string | null;
    };

export function inkBridgeAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.lemmaInk?.postMessage === "function"
  );
}

function post(message: InkInMessage): void {
  if (!inkBridgeAvailable()) return;
  const raw = JSON.stringify(message);
  if (raw.length > MAX_MESSAGE_CHARS) return;
  try {
    window.lemmaInk?.postMessage(raw);
  } catch {
    /* channel closed mid-navigation */
  }
}

/** Reading scope: account + immutable document identity (null account = signed out). */
export function sendHello(
  accountId: string | null,
  documentId: string,
  revisionId: string,
  syncEnabled = false,
): void {
  post({
    v: VERSION,
    type: "hello",
    accountId,
    documentId,
    revisionId,
    syncEnabled,
  });
}

export interface PageGeometryInput {
  layoutId: string;
  pageId: string;
  viewportW: number;
  viewportH: number;
  pageRect: [number, number, number, number];
  scrollX: number;
  scrollY: number;
  blocks: InkBlockMsg[];
}

/**
 * Builds and validates the `page` envelope. Throws on anything the native
 * side would reject, so callers can skip the message instead of sending it.
 */
export function pageMessage(
  input: PageGeometryInput,
): Extract<InkInMessage, { type: "page" }> {
  const finite = (value: number) => Number.isFinite(value);
  const rectOk = (r: readonly number[]) => {
    if (r.length !== 4) return false;
    const [l, t, rr, b] = [r[0]!, r[1]!, r[2]!, r[3]!];
    return [l, t, rr, b].every(finite) && rr > l && b > t;
  };
  const boxOk = (b: readonly number[]) => {
    if (b.length !== 4) return false;
    const [l, t, rr, bb] = [b[0]!, b[1]!, b[2]!, b[3]!];
    return (
      [l, t, rr, bb].every(finite) &&
      rr > l &&
      bb > t &&
      l >= 0 &&
      t >= 0 &&
      rr <= 1 &&
      bb <= 1
    );
  };
  if (!input.layoutId || !input.pageId)
    throw new Error("missing page identity");
  if (
    !finite(input.viewportW) ||
    !finite(input.viewportH) ||
    input.viewportW <= 0 ||
    input.viewportH <= 0
  )
    throw new Error("viewport must be positive");
  if (!rectOk(input.pageRect))
    throw new Error("page rect must be a non-empty ordered rect");
  if (!finite(input.scrollX) || !finite(input.scrollY))
    throw new Error("scroll must be finite");
  if (input.blocks.length > MAX_BLOCKS) throw new Error("too many blocks");
  for (const block of input.blocks) {
    if (!block.id) throw new Error("block id missing");
    if (!boxOk(block.box))
      throw new Error(`block ${block.id} box is not page-normalized`);
  }
  const [pl, pt, pr, pb] = [
    input.pageRect[0]!,
    input.pageRect[1]!,
    input.pageRect[2]!,
    input.pageRect[3]!,
  ];
  return {
    v: VERSION,
    type: "page",
    layoutId: input.layoutId,
    pageId: input.pageId,
    viewportW: input.viewportW,
    viewportH: input.viewportH,
    page: [pl, pt, pr, pb],
    scrollX: input.scrollX,
    scrollY: input.scrollY,
    blocks: input.blocks.map((b) => ({
      id: b.id,
      text: b.text.slice(0, 200),
      box: [b.box[0]!, b.box[1]!, b.box[2]!, b.box[3]!],
    })),
  };
}

export function sendPage(input: PageGeometryInput): void {
  post(pageMessage(input));
}

export function sendLeave(): void {
  post({ v: VERSION, type: "leave" });
}

/** Explicit user action: erase all ink on the current page. */
export function sendClear(): void {
  post({ v: VERSION, type: "clear" });
}

/** Ask panel visibility: while open, the native ink overlay hides so it never covers the panel. */
export function sendPanel(open: boolean): void {
  post({ v: VERSION, type: "panel", open });
}

/**
 * Explicit sign-out: stops native synchronization and hides the scoped ink.
 * P1.2-D1 v2: the shell RETAINS the durable native annotation data in its
 * origin/account scope; nothing is wiped.
 */
export function sendLogout(accountId?: string | null): void {
  post(
    accountId === undefined
      ? { v: VERSION, type: "logout" }
      : { v: VERSION, type: "logout", accountId },
  );
}

/**
 * Returns a transport response to a native sync request. The WebView holds no
 * durable sync state: if this message is lost, the native side keeps the
 * frozen operation and re-sends it under a fresh request id.
 */
export function sendSyncResponse(
  reqId: string,
  ok: boolean,
  body?: string | null,
): void {
  post({ v: VERSION, type: "syncResponse", reqId, ok, body: body ?? null });
}

/** Explicit retry control: asks the native coordinator to re-drain. */
export function sendSyncRetry(): void {
  post({ v: VERSION, type: "syncRetry" });
}

/** Validates a native→web envelope; returns null for anything unexpected. */
export function decodeOut(raw: unknown): InkOutMessage | null {
  if (typeof raw !== "string" || raw.length > MAX_MESSAGE_CHARS) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const msg = value as Record<string, unknown>;
  if (msg["v"] !== VERSION || typeof msg["type"] !== "string") return null;
  switch (msg["type"]) {
    case "ready":
      return typeof msg["onyxAvailable"] === "boolean"
        ? { v: 1, type: "ready", onyxAvailable: msg["onyxAvailable"] }
        : null;
    case "pageAccepted":
      return typeof msg["page"] === "string"
        ? { v: 1, type: "pageAccepted", page: msg["page"] }
        : null;
    case "selection":
      return Array.isArray(msg["blocks"]) &&
        msg["blocks"].every((b) => typeof b === "string") &&
        typeof msg["strokes"] === "number"
        ? {
            v: 1,
            type: "selection",
            blocks: msg["blocks"] as string[],
            strokes: msg["strokes"],
          }
        : null;
    case "inkState":
      return typeof msg["enabled"] === "boolean" &&
        (msg["reason"] === null || typeof msg["reason"] === "string")
        ? {
            v: 1,
            type: "inkState",
            enabled: msg["enabled"],
            reason: msg["reason"] as string | null,
          }
        : null;
    case "error":
      return typeof msg["message"] === "string"
        ? { v: 1, type: "error", message: msg["message"] }
        : null;
    case "syncRequest": {
      const kind = msg["kind"];
      if (
        typeof msg["reqId"] !== "string" ||
        msg["reqId"].length === 0 ||
        msg["reqId"].length > 128 ||
        (kind !== "submitOps" && kind !== "fetchPage") ||
        typeof msg["body"] !== "string"
      )
        return null;
      return {
        v: 1,
        type: "syncRequest",
        reqId: msg["reqId"],
        kind,
        body: msg["body"],
      };
    }
    case "syncStatus":
      return typeof msg["state"] === "string" &&
        (msg["page"] === null || typeof msg["page"] === "string") &&
        (msg["message"] === null || typeof msg["message"] === "string")
        ? {
            v: 1,
            type: "syncStatus",
            page: msg["page"] as string | null,
            state: msg["state"],
            message: msg["message"] as string | null,
          }
        : null;
    default:
      return null;
  }
}

/** Subscribes to native→web envelopes; returns an unsubscribe. No-op outside the shell. */
export function onInkOut(
  listener: (message: InkOutMessage) => void,
): () => void {
  const port = typeof window !== "undefined" ? window.lemmaInk : undefined;
  if (!port) return () => {};
  const handler = (event: MessageEvent) => {
    const decoded = decodeOut(event.data);
    if (decoded) listener(decoded);
  };
  port.addEventListener("message", handler);
  return () => port.removeEventListener("message", handler);
}

export type SelectionResolution =
  | { kind: "single"; blockId: string }
  | { kind: "ambiguous"; blockIds: string[] }
  | { kind: "none" };

/**
 * Resolves native selection candidates to semantic block IDs. Unknown IDs are
 * dropped; exactly one match opens Ask directly, several are an explicit
 * ambiguity the learner must resolve, zero is a no-match.
 */
export function resolveSelection(
  blockIds: readonly string[],
  validIds: ReadonlySet<string>,
): SelectionResolution {
  const valid = blockIds.filter((id) => validIds.has(id));
  if (valid.length === 1) return { kind: "single", blockId: valid[0]! };
  if (valid.length > 1) return { kind: "ambiguous", blockIds: valid };
  return { kind: "none" };
}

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

/** One bridge message must stay bounded; the contract bounds are shared with native. */
export const MAX_MESSAGE_CHARS = 192 * 1024;

const VERSION = 1;
const MAX_BLOCKS = 512;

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
      type: "restore";
      documentId: string;
      revisionId: string;
      layoutId: string;
      pageId: string;
      /** Server-acknowledged annotations for exactly this page identity. */
      annotations: NativeAnnotationMsg[];
      /** Identifies one restore transfer; native applies only a whole transfer. */
      transfer: string;
      /** 1-based position of this chunk and the number of chunks in the transfer. */
      index: number;
      of: number;
      /** True on the final chunk: native applies the accumulated page atomically. */
      last: boolean;
    }
  | {
      v: 1;
      type: "synced";
      accountId: string;
      documentId: string;
      revisionId: string;
      layoutId: string;
      pageId: string;
      /** The native snapshot number this client durably *queued* (local handoff). */
      emitSeq: number;
    }
  | {
      v: 1;
      type: "committed";
      accountId: string;
      documentId: string;
      revisionId: string;
      layoutId: string;
      pageId: string;
      /** The native snapshot number the *server* committed. */
      emitSeq: number;
    }
  | {
      v: 1;
      type: "outboxStash";
      accountId: string;
      /** Mirror of the unsent operations, so browser storage loss cannot lose them. */
      json: string;
    }
  | { v: 1; type: "outboxRequest"; accountId: string };

/** One annotation as the native side emits/accepts it; `payload` is validated by annotationSync. */
export interface NativeAnnotationMsg {
  id: string;
  payload: unknown;
}

export const MAX_NATIVE_ANNOTATIONS = 32;

export type InkOutMessage =
  | { v: 1; type: "ready"; onyxAvailable: boolean }
  | { v: 1; type: "pageAccepted"; page: string }
  | { v: 1; type: "selection"; blocks: string[]; strokes: number }
  | { v: 1; type: "inkState"; enabled: boolean; reason: string | null }
  | { v: 1; type: "error"; message: string }
  | {
      v: 1;
      type: "annotations";
      documentId: string;
      revisionId: string;
      layoutId: string;
      pageId: string;
      /** True when the shell encoded the whole page (nothing was dropped). */
      complete: boolean;
      /** Monotonic per page snapshot number, echoed back by `sendSynced`. */
      emitSeq: number;
      /** Local annotation snapshots of the current page (P1.2-D1). */
      annotations: NativeAnnotationMsg[];
    }
  | {
      v: 1;
      type: "restored";
      documentId: string;
      revisionId: string;
      layoutId: string;
      pageId: string;
      transfer: string;
      accepted: boolean;
      reason: string | null;
    }
  | { v: 1; type: "outboxStashed"; ok: boolean }
  | { v: 1; type: "outbox"; json: string | null };

export function inkBridgeAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.lemmaInk?.postMessage === "function"
  );
}

function post(message: InkInMessage): void {
  if (!inkBridgeAvailable()) return;
  const raw = JSON.stringify(message);
  if (raw.length > MAX_MESSAGE_CHARS) {
    // Never drop an envelope silently: the caller must surface it.
    throw new RangeError(
      `The '${message.type}' message exceeds the ${MAX_MESSAGE_CHARS}-character bridge limit.`,
    );
  }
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
): void {
  post({ v: VERSION, type: "hello", accountId, documentId, revisionId });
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

/** Explicit sign-out: asks the shell to wipe the scoped local ink. */
export function sendLogout(accountId?: string | null): void {
  post(
    accountId === undefined
      ? { v: VERSION, type: "logout" }
      : { v: VERSION, type: "logout", accountId },
  );
}

/**
 * Mirrors the native `InkGeometry.pageKeyComponent` sanitizer so the web app uses
 * exactly the page identity tokens the shell persists under. Raw DOM ids (for
 * example `rev1/scientific-v1/…`) and the native token must never be mixed: the
 * server contract only accepts the sanitized form, and a mismatch would make a
 * page look like a different layout identity.
 */
export function inkScopeToken(raw: string, maxChars = 64): string | null {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, maxChars);
  return cleaned.length > 0 ? cleaned : null;
}

export interface RestoreInput {
  documentId: string;
  revisionId: string;
  layoutId: string;
  pageId: string;
  annotations: NativeAnnotationMsg[];
  transfer: string;
  index: number;
  of: number;
  last: boolean;
}

/**
 * Hands acknowledged server annotations back to the native overlay for one
 * exact page identity. Native applies them only when it has no local ink for
 * that page, so a restore can never overwrite ink captured on this device and
 * ink is never relocated onto another layout identity.
 */
export function sendRestore(input: RestoreInput): void {
  // The caller chunks the page (see restoreChunks): this function never clips a
  // chunk, it refuses one that would not fit instead.
  const annotations: NativeAnnotationMsg[] = [];
  for (const annotation of input.annotations) {
    if (typeof annotation.id !== "string" || !annotation.id) {
      throw new Error("restore chunk carries an annotation without an id");
    }
    if (!annotation.payload || typeof annotation.payload !== "object") {
      throw new Error("restore chunk carries an annotation without a payload");
    }
    annotations.push({ id: annotation.id, payload: annotation.payload });
  }
  if (annotations.length > MAX_NATIVE_ANNOTATIONS) {
    throw new Error("restore chunk is larger than the bridge allows");
  }
  if (!input.transfer) throw new Error("restore chunk has no transfer id");
  if (
    !Number.isInteger(input.of) ||
    !Number.isInteger(input.index) ||
    input.of < 1 ||
    input.index < 1 ||
    input.index > input.of
  ) {
    throw new Error("restore chunk position is out of range");
  }
  if (input.last !== (input.index === input.of)) {
    throw new Error("restore chunk flags disagree with its position");
  }
  post({
    v: VERSION,
    type: "restore",
    documentId: input.documentId,
    revisionId: input.revisionId,
    layoutId: input.layoutId,
    pageId: input.pageId,
    annotations,
    transfer: input.transfer,
    index: input.index,
    of: input.of,
    last: input.last,
  });
}

/**
 * Confirms that this client durably *queued* native snapshot `emitSeq`. This is a
 * local handoff only: it never authorizes the shell to delete its own copy.
 */
export function sendSynced(input: FenceInput & { emitSeq: number }): void {
  post({
    v: VERSION,
    type: "synced",
    accountId: input.accountId,
    documentId: input.documentId,
    revisionId: input.revisionId,
    layoutId: input.layoutId,
    pageId: input.pageId,
    emitSeq: input.emitSeq,
  });
}

/**
 * Reports that the *server* committed every operation derived from native
 * snapshot `emitSeq`. Only this acknowledgement makes the device copy redundant.
 */
export function sendCommitted(input: FenceInput & { emitSeq: number }): void {
  if (!Number.isInteger(input.emitSeq) || input.emitSeq < 1) return;
  post({
    v: VERSION,
    type: "committed",
    accountId: input.accountId,
    documentId: input.documentId,
    revisionId: input.revisionId,
    layoutId: input.layoutId,
    pageId: input.pageId,
    emitSeq: input.emitSeq,
  });
}

/** Mirrors the unsent operations into native storage (server-switch safe). */
export function sendOutboxStash(input: {
  accountId: string;
  json: string;
}): void {
  if (!input.accountId) return;
  if (input.json.length > MAX_MESSAGE_CHARS) return;
  post({
    v: VERSION,
    type: "outboxStash",
    accountId: input.accountId,
    json: input.json,
  });
}

/** Asks native for the last mirrored outbox of this account. */
export function requestOutbox(accountId: string): void {
  if (!accountId) return;
  post({ v: VERSION, type: "outboxRequest", accountId });
}

export interface FenceInput {
  accountId: string;
  documentId: string;
  revisionId: string;
  layoutId: string;
  pageId: string;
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
    case "annotations": {
      const ids = ["documentId", "revisionId", "layoutId", "pageId"] as const;
      if (!ids.every((key) => typeof msg[key] === "string" && msg[key]))
        return null;
      if (typeof msg["complete"] !== "boolean") return null;
      const emitSeq = msg["emitSeq"];
      if (
        typeof emitSeq !== "number" ||
        !Number.isInteger(emitSeq) ||
        emitSeq < 0
      ) {
        return null;
      }
      if (!Array.isArray(msg["annotations"])) return null;
      if (msg["annotations"].length > MAX_NATIVE_ANNOTATIONS) return null;
      const annotations: NativeAnnotationMsg[] = [];
      for (const entry of msg["annotations"]) {
        if (typeof entry !== "object" || entry === null) return null;
        const candidate = entry as { id?: unknown; payload?: unknown };
        if (typeof candidate.id !== "string" || !candidate.id) return null;
        if (
          typeof candidate.payload !== "object" ||
          candidate.payload === null
        ) {
          return null;
        }
        annotations.push({ id: candidate.id, payload: candidate.payload });
      }
      if (JSON.stringify(annotations).length > MAX_MESSAGE_CHARS) return null;
      return {
        v: 1,
        type: "annotations",
        documentId: msg["documentId"] as string,
        revisionId: msg["revisionId"] as string,
        layoutId: msg["layoutId"] as string,
        pageId: msg["pageId"] as string,
        complete: msg["complete"] as boolean,
        emitSeq,
        annotations,
      };
    }
    case "restored": {
      const ids = ["documentId", "revisionId", "layoutId", "pageId"] as const;
      if (!ids.every((key) => typeof msg[key] === "string" && msg[key]))
        return null;
      if (typeof msg["transfer"] !== "string" || !msg["transfer"]) return null;
      if (typeof msg["accepted"] !== "boolean") return null;
      if (msg["reason"] !== null && typeof msg["reason"] !== "string")
        return null;
      return {
        v: 1,
        type: "restored",
        documentId: msg["documentId"] as string,
        revisionId: msg["revisionId"] as string,
        layoutId: msg["layoutId"] as string,
        pageId: msg["pageId"] as string,
        transfer: msg["transfer"] as string,
        accepted: msg["accepted"] as boolean,
        reason: msg["reason"] as string | null,
      };
    }
    case "outboxStashed":
      return typeof msg["ok"] === "boolean"
        ? { v: 1, type: "outboxStashed", ok: msg["ok"] }
        : null;
    case "outbox": {
      const json = msg["json"];
      if (json !== null && typeof json !== "string") return null;
      if (typeof json === "string" && json.length > MAX_MESSAGE_CHARS)
        return null;
      return { v: 1, type: "outbox", json: json as string | null };
    }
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

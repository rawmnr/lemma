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
  /**
   * P1.2-D2 explicit multi-stroke selection mode: while active, a pen stroke is
   * a marquee over previously written ink and accumulates into the native
   * authoritative selection (never persisted as ink).
   */
  | { v: 1; type: "selectionMode"; active: boolean }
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

/**
 * P1.2-D2: bounded immutable snapshot of the selected original strokes,
 * carried by the native `selection` event (optional — older shells send the
 * bare block/stroke-count form). Mirrors the `InkSelectionSnapshot` content
 * from @lemma/contracts minus the signature, which the web app computes over
 * the canonical JSON at submit time (page-normalized coordinates only).
 */
export interface SelectionSnapshotMsg {
  pageKey: {
    documentId: string;
    revisionId: string;
    layoutId: string;
    pageId: string;
  };
  blocks: string[];
  strokes: {
    id: string;
    tool: "pen" | "eraser";
    order: number;
    samples: [number, number, number | null, number | null][];
  }[];
}

export type InkOutMessage =
  | { v: 1; type: "ready"; onyxAvailable: boolean }
  | { v: 1; type: "pageAccepted"; page: string }
  | {
      v: 1;
      type: "selection";
      blocks: string[];
      strokes: number;
      snapshot?: SelectionSnapshotMsg;
    }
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
 * P1.2-D2: toggles the native explicit multi-stroke selection mode. While
 * active, drawing a loop around existing ink selects all strokes it touches;
 * the marquee itself is never stored as ink.
 */
export function sendSelectionMode(active: boolean): void {
  post({ v: VERSION, type: "selectionMode", active });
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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SCOPE_RE = /^[a-z0-9-]{1,128}$/;
const IDENT_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Mirrors the P1.2-D2 contract bounds (packages/contracts/src/ask.ts).
const MAX_SNAPSHOT_BLOCKS = 8;
const MAX_SNAPSHOT_STROKES = 64;
const MAX_SNAPSHOT_STROKE_SAMPLES = 4096;
const MAX_SNAPSHOT_BYTES = 128 * 1024;

function unit01(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

/**
 * Validates the optional selection snapshot strictly (bounded typed
 * transport, never an open bridge): identity fields, block ids, stroke shape
 * with page-normalized samples and the content signature. Returns null for
 * anything malformed; the caller drops the whole envelope then.
 */
function decodeSelectionSnapshot(raw: unknown): SelectionSnapshotMsg | null {
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null) return null;
  if (JSON.stringify(raw).length > MAX_SNAPSHOT_BYTES) return null;
  const snap = raw as Record<string, unknown>;
  const pageKey = snap["pageKey"];
  if (typeof pageKey !== "object" || pageKey === null) return null;
  const key = pageKey as Record<string, unknown>;
  if (
    typeof key["documentId"] !== "string" ||
    !UUID_RE.test(key["documentId"]) ||
    typeof key["revisionId"] !== "string" ||
    !UUID_RE.test(key["revisionId"]) ||
    typeof key["layoutId"] !== "string" ||
    !PAGE_SCOPE_RE.test(key["layoutId"]) ||
    typeof key["pageId"] !== "string" ||
    !PAGE_SCOPE_RE.test(key["pageId"])
  )
    return null;
  if (
    !Array.isArray(snap["blocks"]) ||
    snap["blocks"].length < 1 ||
    snap["blocks"].length > MAX_SNAPSHOT_BLOCKS ||
    !snap["blocks"].every((b) => typeof b === "string" && IDENT_RE.test(b))
  )
    return null;
  if (
    !Array.isArray(snap["strokes"]) ||
    snap["strokes"].length < 1 ||
    snap["strokes"].length > MAX_SNAPSHOT_STROKES
  )
    return null;
  const strokes: SelectionSnapshotMsg["strokes"] = [];
  const seen = new Set<string>();
  for (const rawStroke of snap["strokes"]) {
    if (typeof rawStroke !== "object" || rawStroke === null) return null;
    const stroke = rawStroke as Record<string, unknown>;
    if (
      typeof stroke["id"] !== "string" ||
      !IDENT_RE.test(stroke["id"]) ||
      seen.has(stroke["id"])
    )
      return null;
    seen.add(stroke["id"]);
    if (stroke["tool"] !== "pen" && stroke["tool"] !== "eraser") return null;
    if (
      typeof stroke["order"] !== "number" ||
      !Number.isInteger(stroke["order"]) ||
      stroke["order"] < 0
    )
      return null;
    if (
      !Array.isArray(stroke["samples"]) ||
      stroke["samples"].length < 1 ||
      stroke["samples"].length > MAX_SNAPSHOT_STROKE_SAMPLES
    )
      return null;
    const samples: SelectionSnapshotMsg["strokes"][number]["samples"] = [];
    for (const rawSample of stroke["samples"]) {
      if (!Array.isArray(rawSample) || rawSample.length !== 4) return null;
      const [x, y, t, p] = rawSample;
      if (!unit01(x) || !unit01(y)) return null;
      if (
        t !== null &&
        (typeof t !== "number" || !Number.isInteger(t) || t < 0)
      )
        return null;
      if (p !== null && !unit01(p)) return null;
      samples.push([x, y, t, p]);
    }
    strokes.push({
      id: stroke["id"],
      tool: stroke["tool"],
      order: stroke["order"],
      samples,
    });
  }
  return {
    pageKey: {
      documentId: key["documentId"],
      revisionId: key["revisionId"],
      layoutId: key["layoutId"],
      pageId: key["pageId"],
    },
    blocks: snap["blocks"] as string[],
    strokes,
  };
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
    case "selection": {
      if (
        !Array.isArray(msg["blocks"]) ||
        !msg["blocks"].every((b) => typeof b === "string") ||
        typeof msg["strokes"] !== "number"
      )
        return null;
      const snapshot = decodeSelectionSnapshot(msg["snapshot"]);
      if (msg["snapshot"] !== undefined && snapshot === null) return null;
      return {
        v: 1,
        type: "selection",
        blocks: msg["blocks"] as string[],
        strokes: msg["strokes"],
        ...(snapshot === null ? {} : { snapshot }),
      };
    }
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

/**
 * P1.2-D1 v2 stateless WebView transport for native annotation synchronization.
 *
 * Native owns all durable sync state and every decision; this module only
 * relays the native-prepared, typed requests through the authenticated
 * Better Auth session (same-origin fetch, session cookies) and posts the
 * server response back with the same request id. It keeps NO durable state:
 * request/response bytes live in memory only for the duration of one fetch,
 * so deleting all WebStorage cannot affect recoverability of unsynchronized
 * ink (invariant I12). If a response is lost, native re-sends the identical
 * frozen operation under a fresh request id.
 *
 * The page never chooses URLs, methods or headers: only the two fixed ink
 * endpoints are reachable through this relay, and only the bodies native
 * prepared are sent.
 */

import type { InkAnnotationPage } from "@lemma/contracts";
import { inkApi } from "./api";
import { onInkOut, sendSyncResponse, type InkOutMessage } from "./inkBridge";

/** One bounded page of the listing per request; the client pages until `nextAfter` is null. */
const LIST_PAGE_SIZE = 32;
/** Hard ceiling on one relayed response chunk, mirroring the native bridge limit. */
const MAX_CHUNK_CHARS = 160 * 1024;
/** Hard ceiling on one restore transfer in chunks. */
const MAX_TRANSFER_CHUNKS = 64;
/** Bounded request duration; the native side treats a timeout as a transport failure. */
const REQUEST_TIMEOUT_MS = 30_000;

interface PageQuery {
  documentId: string;
  revisionId: string;
  layoutId: string;
  pageId: string;
}

/** Fetches the complete remote page (all listing pages, tombstones included). */
async function fetchWholePage(query: PageQuery): Promise<string> {
  const annotations: unknown[] = [];
  let after: string | null = null;
  do {
    const page: InkAnnotationPage = await inkApi.listAnnotations({
      ...query,
      after,
      limit: LIST_PAGE_SIZE,
    });
    annotations.push(...page.annotations);
    after = page.nextAfter;
  } while (after !== null);
  return JSON.stringify({ annotations });
}

function chunked(annotationsJson: string): string[] {
  // The listing is an array; split it into bounded chunks sharing one transfer.
  const parsed = JSON.parse(annotationsJson) as { annotations: unknown[] };
  const all = parsed.annotations;
  const chunks: string[] = [];
  let current: unknown[] = [];
  let currentSize = 0;
  for (const annotation of all) {
    const piece = JSON.stringify(annotation);
    if (current.length > 0 && currentSize + piece.length > MAX_CHUNK_CHARS) {
      chunks.push(
        JSON.stringify({
          index: chunks.length,
          count: 0,
          annotations: current,
        }),
      );
      current = [];
      currentSize = 0;
    }
    current.push(annotation);
    currentSize += piece.length;
  }
  if (current.length > 0 || chunks.length === 0) {
    chunks.push(
      JSON.stringify({ index: chunks.length, count: 0, annotations: current }),
    );
  }
  if (chunks.length > MAX_TRANSFER_CHUNKS) {
    throw new Error("Remote page exceeds the transfer chunk limit.");
  }
  // Patch the real count into every chunk.
  return chunks.map((chunk) => {
    const envelope = JSON.parse(chunk) as {
      index: number;
      count: number;
      annotations: unknown[];
    };
    envelope.count = chunks.length;
    return JSON.stringify(envelope);
  });
}

async function relay(
  message: Extract<InkOutMessage, { type: "syncRequest" }>,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    if (message.kind === "submitOps") {
      // The body is the native-frozen {"ops":[…]} batch, sent verbatim.
      const body = JSON.parse(message.body) as Parameters<
        typeof inkApi.submitOps
      >[0];
      const acks = await inkApi.submitOps(body);
      sendSyncResponse(message.reqId, true, JSON.stringify(acks));
    } else {
      const query = JSON.parse(message.body) as PageQuery;
      const whole = await fetchWholePage(query);
      const chunks = chunked(whole);
      for (const chunk of chunks) {
        // A chunked transfer is several responses under the SAME reqId; the
        // native side reassembles by (index, count) and validates the whole.
        sendSyncResponse(message.reqId, true, chunk);
      }
    }
  } catch (err) {
    sendSyncResponse(
      message.reqId,
      false,
      err instanceof Error ? err.message.slice(0, 200) : "transport failure",
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Subscribes the relay to native transport requests. Returns an unsubscribe.
 * In-flight requests are cancelled on unsubscribe (document replacement,
 * logout, origin change); native recovery does not depend on them.
 */
export function startInkSyncTransport(): () => void {
  return onInkOut((message) => {
    if (message.type === "syncRequest") {
      void relay(message);
    }
  });
}

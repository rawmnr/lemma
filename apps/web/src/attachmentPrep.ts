/**
 * P1.2-D2 review fixes: atomic attachment preparation + full PageKey fencing.
 *
 * Pure, unit-tested logic behind the AskPanel attachment lifecycle. The
 * handwritten attachment is a small state machine — none → preparing →
 * ready | failed — bound to the EXACT current selection scope (full PageKey
 * + stroke identities), so a late crop or signature from a previous selection
 * can never be submitted, and a failed preparation never silently degrades
 * into a text-only request while handwriting is displayed as attached.
 */

import type { SelectionSnapshotMsg } from "./inkBridge";
import type { CropResult } from "./selectionCrop";
import type { InkSelectionSnapshot } from "@lemma/contracts";

export type PrepState =
  | { status: "none" }
  | { status: "preparing"; scope: string }
  | {
      status: "ready";
      scope: string;
      snapshot: InkSelectionSnapshot;
      crop: CropResult;
    }
  | { status: "failed"; scope: string; error: string };

export type PrepEvent =
  | { type: "begin"; scope: string }
  | {
      type: "succeeded";
      scope: string;
      snapshot: InkSelectionSnapshot;
      crop: CropResult;
    }
  | { type: "failed"; scope: string; error: string }
  | { type: "reset" };

/**
 * One preparation run is valid only for its own scope: events carrying a
 * different scope are stale (selection replaced, page/layout switched) and
 * ignored, so a delayed crop/signature can never overwrite a newer run.
 */
export function prepReducer(state: PrepState, event: PrepEvent): PrepState {
  switch (event.type) {
    case "reset":
      return { status: "none" };
    case "begin":
      return { status: "preparing", scope: event.scope };
    case "succeeded":
      if (state.status !== "preparing" || state.scope !== event.scope) {
        return state;
      }
      return {
        status: "ready",
        scope: event.scope,
        snapshot: event.snapshot,
        crop: event.crop,
      };
    case "failed":
      if (state.status !== "preparing" || state.scope !== event.scope) {
        return state;
      }
      return { status: "failed", scope: event.scope, error: event.error };
  }
}

/** Identity of one exact selection: full PageKey plus stroke identities. */
export function selectionScope(snapshot: SelectionSnapshotMsg): string {
  const key = snapshot.pageKey;
  const pageKey = `${key.documentId}/${key.revisionId}/${key.layoutId}/${key.pageId}`;
  const strokes = snapshot.strokes
    .map((s) => s.id)
    .sort()
    .join(",");
  return `${pageKey}#${snapshot.blocks.slice().sort().join(",")}#${strokes}`;
}

/**
 * Sanitizes one PageKey component exactly like the native shell
 * (InkGeometry.pageKeyComponent): lowercase, every char outside [a-z0-9-]
 * becomes "-", leading/trailing dashes trimmed, capped. The web layout id
 * contains "/" separators while the native snapshot carries the sanitized
 * form, so fencing must compare sanitized components.
 */
export function sanitizePageKeyComponent(raw: string, maxChars = 128): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxChars);
}

/**
 * Full PageKey fencing: a snapshot/selection event is valid only when ALL of
 * documentId, revisionId, layoutId and pageId match the expected current
 * scope. A late event from another page or layout of the same revision is
 * rejected even though document and revision match.
 */
export function fencePageKey(
  snapshotPageKey: SelectionSnapshotMsg["pageKey"],
  expected: {
    documentId: string | undefined;
    revisionId: string | undefined;
    layoutId: string | undefined;
    pageId: string | undefined;
  },
): boolean {
  return (
    !!expected.documentId &&
    !!expected.revisionId &&
    !!expected.layoutId &&
    !!expected.pageId &&
    snapshotPageKey.documentId === expected.documentId &&
    snapshotPageKey.revisionId === expected.revisionId &&
    snapshotPageKey.layoutId === expected.layoutId &&
    snapshotPageKey.pageId === expected.pageId
  );
}

/** A preparation that reached ready for its own scope. */
export type ReadyPrep = Extract<PrepState, { status: "ready" }>;

/**
 * The SINGLE effective attachment-ready state, derived synchronously in
 * render (never via passive effects): handwriting must currently be displayed
 * (a selection exists and was not removed), preparation must be ready, AND
 * the preparation scope must equal the current selection scope. Preview,
 * submit gating and payload assembly all consume this one value, so a
 * removed, replaced or page-invalidated selection can never be previewed or
 * submitted as a stale attachment — even in the render before any effect
 * resets the prep state.
 */
export function readyAttachment(
  prep: PrepState,
  inkDisplayed: boolean,
  inkScope: string | null,
): ReadyPrep | null {
  if (!inkDisplayed || inkScope === null) return null;
  if (prep.status !== "ready" || prep.scope !== inkScope) return null;
  return prep;
}

/**
 * Submit gating on the same synchronous effective state. While handwriting is
 * displayed as attached (a selection exists and was not removed), submission
 * is allowed ONLY when the attachment is effectively ready — never while
 * preparing, and never after a failure (the learner must retry or explicitly
 * remove the attachment; the request then honestly carries no attachment
 * instead of silently omitting the image). Without a displayed attachment, a
 * non-empty question alone is submittable.
 */
export function canSubmit(
  prep: PrepState,
  inkDisplayed: boolean,
  inkScope: string | null,
  question: string,
): boolean {
  if (inkDisplayed) return readyAttachment(prep, true, inkScope) !== null;
  return question.trim().length > 0;
}

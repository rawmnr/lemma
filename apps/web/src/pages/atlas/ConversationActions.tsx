import {
  ReconcileCreation,
  useAtlasConversationAction,
  type AtlasConversationTarget,
} from "../../learningSession";
import { ErrorBox } from "../../ui";

export type { AtlasConversationTarget } from "../../learningSession";

function IdleActions({
  target,
  paused,
  activate,
}: {
  target: AtlasConversationTarget;
  paused: boolean;
  activate: (target: AtlasConversationTarget, prompt: string) => void;
}) {
  const start = (prompt: string) => activate(target, prompt);
  if (target.kind === "index")
    return (
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={paused}
          onClick={() => start("Explore a new domain")}
        >
          Explore new domain
        </button>
      </div>
    );
  if (target.kind === "domain")
    return (
      <div className="actions">
        <button
          type="button"
          className="primary"
          disabled={paused}
          onClick={() => start(`Learn ${target.label}`)}
        >
          Learn
        </button>
        <button
          type="button"
          className="secondary"
          disabled={paused}
          onClick={() => start(`Explore ${target.label}`)}
        >
          Explore
        </button>
      </div>
    );
  return (
    <div className="actions">
      <button
        type="button"
        className="primary"
        disabled={paused}
        onClick={() => start(`Discuss ${target.label}`)}
      >
        {target.kind === "concept"
          ? "Discuss this concept"
          : "Discuss this skill"}
      </button>
    </div>
  );
}

/**
 * The create-only Atlas conversation action. It renders either the contextual
 * CTA for the current target (with a plain editable display prompt) or the
 * route-owned pending operation, latched across Atlas visits. Activating it
 * creates a new independent global learning conversation carrying the prompt
 * and hands it to the existing Agent composer, which owns the draft, its
 * Send, and any admission recovery. The Atlas action never admits a turn.
 */
export function AtlasConversationActions({
  target,
}: {
  target: AtlasConversationTarget;
}) {
  const { controller, operation, paused } = useAtlasConversationAction();
  if (!controller) return null;
  if (!operation)
    return (
      <IdleActions
        target={target}
        paused={paused}
        activate={controller.activate}
      />
    );
  if (operation.phase === "creating")
    return (
      <div className="first-send-recovery">
        <p role="status">
          {operation.target.kind === "index"
            ? "Creating a conversation…"
            : `Creating a conversation about ${operation.target.label}…`}
        </p>
      </div>
    );
  if (operation.phase === "createRejected")
    return (
      <div className="first-send-recovery">
        <ErrorBox
          message={`Conversation creation rejected. Your draft is kept. ${operation.error ?? ""}`}
        />
        <div className="actions">
          <button
            type="button"
            onClick={controller.retryCreate}
            disabled={paused}
          >
            Retry creation
          </button>
          <button
            type="button"
            className="secondary"
            onClick={controller.dismiss}
            disabled={paused}
          >
            Discard
          </button>
        </div>
      </div>
    );
  if (operation.phase === "createUnconfirmed")
    return (
      <div className="first-send-recovery">
        <p role="status">
          {operation.target.kind === "index"
            ? "Your draft is kept. Choose where to continue it."
            : `Your draft about ${operation.target.label} is kept. Choose where to continue it.`}
        </p>
        <ReconcileCreation
          choose={controller.resolveAmbiguity}
          conflict={operation.conflict}
        />
      </div>
    );
  return null;
}

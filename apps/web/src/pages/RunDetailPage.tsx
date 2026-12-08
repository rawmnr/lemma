import { useState } from "react";
import { RunPanel } from "../RunPanel";
import { navigate } from "../router";

export function RunDetailPage({ runId }: { runId: string }) {
  const [runType, setRunType] = useState<
    "diagnostic" | "document_generation" | "contextual_ask" | null
  >(null);
  const isDocument = runType === "document_generation";
  return (
    <div className="stack">
      <RunPanel runId={runId} onUpdate={(run) => setRunType(run.runType)} />
      <div className="actions">
        <button
          className="secondary"
          onClick={() => navigate(isDocument ? "/documents" : "/history")}
        >
          Back to {isDocument ? "library" : "history"}
        </button>
      </div>
    </div>
  );
}

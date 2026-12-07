import { RunPanel } from "../RunPanel";
import { navigate } from "../router";

export function RunDetailPage({ runId }: { runId: string }) {
  return (
    <div className="stack">
      <RunPanel runId={runId} />
      <div className="actions">
        <button className="secondary" onClick={() => navigate("/history")}>
          Back to history
        </button>
      </div>
    </div>
  );
}

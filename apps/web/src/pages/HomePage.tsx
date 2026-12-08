import { useAuth } from "../auth";
import { navigate } from "../router";
import { Card } from "../ui";

export function HomePage() {
  const { me } = useAuth();
  if (!me) return null;

  return (
    <div className="stack">
      <Card title={`Welcome, ${me.name}`}>
        <p className="lede">
          A quiet place to learn, think, and return to what matters. Run a
          diagnostic to check your current understanding.
        </p>
        <div className="actions">
          <button onClick={() => navigate("/diagnose")}>New diagnostic</button>
          <button className="secondary" onClick={() => navigate("/history")}>
            Run history
          </button>
        </div>
      </Card>

      <Card title="Profile">
        <dl className="kv">
          <div>
            <dt>Name</dt>
            <dd>{me.name}</dd>
          </div>
          <div>
            <dt>Email</dt>
            <dd>{me.email}</dd>
          </div>
          <div>
            <dt>Role</dt>
            <dd>{me.role}</dd>
          </div>
        </dl>
      </Card>
    </div>
  );
}

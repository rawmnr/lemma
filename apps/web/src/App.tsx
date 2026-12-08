import type { ReactNode } from "react";
import { useAuth } from "./auth";
import { LoginPage } from "./pages/LoginPage";
import { HomePage } from "./pages/HomePage";
import { DiagnosticPage } from "./pages/DiagnosticPage";
import { RunDetailPage } from "./pages/RunDetailPage";
import { AdminPanel } from "./pages/AdminPanel";
import { navigate, useRoute } from "./router";
import { Card } from "./ui";

function Shell({ children }: { children: ReactNode }) {
  const { me, signOut } = useAuth();
  if (!me) return null;
  return (
    <main>
      <header>
        <span className="mark">L</span>
        <span>LEMMA</span>
        <span className="phase">P1.0 · PLATFORM FOUNDATION</span>
      </header>
      <nav className="nav" aria-label="Primary">
        <button onClick={() => navigate("/")}>Home</button>
        <button onClick={() => navigate("/diagnose")}>Diagnose</button>
        <button onClick={() => navigate("/history")}>History</button>
        {me.role === "admin" && (
          <button onClick={() => navigate("/admin")}>Admin</button>
        )}
        <span className="nav-user">
          {me.name} · {me.role}
        </span>
        <button className="secondary" onClick={() => void signOut()}>
          Sign out
        </button>
      </nav>
      <div className="content">{children}</div>
      <footer>
        <span>Private by design.</span>
        <span>Built for careful learning.</span>
      </footer>
    </main>
  );
}

function AccessDenied() {
  return (
    <Card title="Admin only">
      <p>This section is restricted to administrator accounts.</p>
    </Card>
  );
}

export function App() {
  const { me, loading } = useAuth();
  const { segments } = useRoute();

  if (loading) {
    return (
      <main>
        <div className="content">
          <p className="muted">Loading…</p>
        </div>
      </main>
    );
  }
  if (!me) {
    return (
      <main>
        <LoginPage />
      </main>
    );
  }

  const first = segments[0];
  let page: ReactNode;
  if (first === "admin") {
    page = me.role === "admin" ? <AdminPanel /> : <AccessDenied />;
  } else if (first === "diagnose" || first === "history") {
    page = <DiagnosticPage />;
  } else if (first === "runs" && segments[1]) {
    page = <RunDetailPage runId={segments[1]} />;
  } else {
    page = <HomePage />;
  }

  return <Shell>{page}</Shell>;
}

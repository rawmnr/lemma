import type { ReactNode } from "react";
import { useAuth } from "./auth";
import { LoginPage } from "./pages/LoginPage";
import { HomePage } from "./pages/HomePage";
import { DiagnosticPage } from "./pages/DiagnosticPage";
import { RunDetailPage } from "./pages/RunDetailPage";
import { LibraryPage } from "./pages/LibraryPage";
import { DraftPage } from "./pages/DraftPage";
import { DocumentPage } from "./pages/DocumentPage";
import { AdminPanel } from "./pages/AdminPanel";
import { AgentRoutePage } from "./pages/AgentPage";
import { AtlasPage } from "./pages/AtlasPage";
import { MemoryPage } from "./pages/MemoryPage";
import { navigate, useRoute } from "./router";
import { Card, ErrorBox } from "./ui";

function Shell({ children }: { children: ReactNode }) {
  const { me, offline, sessionError, signOut } = useAuth();
  if (!me) return null;
  return (
    <main>
      <header>
        <span className="mark">L</span>
        <span>LEMMA</span>
        <span className="phase">P1.1-B · SCIENTIFIC READER</span>
      </header>
      <nav className="nav" aria-label="Primary">
        <button onClick={() => navigate("/")}>Home</button>
        <button onClick={() => navigate("/agent")}>Agent</button>
        <button onClick={() => navigate("/atlas")}>Atlas</button>
        <button onClick={() => navigate("/memory")}>Memory</button>
        <button onClick={() => navigate("/diagnose")}>Diagnose</button>
        <button onClick={() => navigate("/history")}>History</button>
        <button onClick={() => navigate("/documents")}>Library</button>
        {me.role === "admin" && (
          <button onClick={() => navigate("/admin")}>Admin</button>
        )}
        {offline && (
          <span className="offline-flag" role="status">
            Offline
          </span>
        )}
        <span className="nav-user">
          {me.name} · {me.role}
        </span>
        <button className="secondary" onClick={() => void signOut()}>
          Sign out
        </button>
      </nav>
      <div className="content">
        <ErrorBox message={sessionError} />
        {children}
      </div>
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
  } else if (first === "agent") {
    page = <AgentRoutePage />;
  } else if (first === "atlas") {
    page = <AtlasPage />;
  } else if (first === "memory") {
    page = <MemoryPage />;
  } else if (first === "diagnose" || first === "history") {
    page = <DiagnosticPage />;
  } else if (first === "runs" && segments[1]) {
    page = <RunDetailPage runId={segments[1]} />;
  } else if (first === "documents") {
    if (segments[1] === "drafts") {
      page = segments[2] ? <DraftPage runId={segments[2]} /> : <LibraryPage />;
    } else if (segments[1]) {
      page = <DocumentPage id={segments[1]} />;
    } else {
      page = <LibraryPage />;
    }
  } else {
    page = <HomePage />;
  }

  return <Shell>{page}</Shell>;
}

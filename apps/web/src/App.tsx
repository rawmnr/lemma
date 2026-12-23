import { lazy, Suspense, useEffect, type ReactNode } from "react";
import "./editorial.css";
import { useAuth } from "./auth";
import { LearningSessionProvider } from "./learningSession";
import { LoginPage } from "./pages/LoginPage";
import { HomePage } from "./pages/HomePage";
import { RunDetailPage } from "./pages/RunDetailPage";
import { LibraryPage } from "./pages/LibraryPage";
import { AtlasPage } from "./pages/AtlasPage";
import { DocumentPage } from "./pages/DocumentPage";
import { DraftPage } from "./pages/DraftPage";
import { AgentRoutePage } from "./pages/AgentPage";
import { AtlasCorrectionSession } from "./pages/atlas/correctionSession";
import { SettingsPage } from "./pages/SettingsPage";
import { getRouteVisit, replaceRoute, useRoute } from "./router";
import { Breadcrumb, Card, ErrorBox, Spinner } from "./ui";
import { RouteErrorBoundary } from "./RouteErrorBoundary";

const AdminPanel = lazy(() =>
  import("./pages/AdminPanel").then(({ AdminPanel }) => ({
    default: AdminPanel,
  })),
);
const DiagnosticPage = lazy(() =>
  import("./pages/DiagnosticPage").then(({ DiagnosticPage }) => ({
    default: DiagnosticPage,
  })),
);
const MemoryPage = lazy(() =>
  import("./pages/MemoryPage").then(({ MemoryPage }) => ({
    default: MemoryPage,
  })),
);

/** Routable first segments; anything else is a nonsemantic redirect to Home. */
const KNOWN_ROUTES: Record<string, true> = {
  login: true,
  admin: true,
  agent: true,
  atlas: true,
  memory: true,
  diagnose: true,
  history: true,
  runs: true,
  documents: true,
  settings: true,
};

/** Online-only pages: in cold offline they must not mount (a mount would run
 * private reads) and show a clear unavailable notice instead. Private-reader
 * and download routes stay reachable. */
const OFFLINE_PRIVATE_PAGES: Record<string, true> = {
  agent: true,
  atlas: true,
  memory: true,
  diagnose: true,
  history: true,
  admin: true,
};

function Shell({ children }: { children: ReactNode }) {
  const {
    me,
    offline: sessionOffline,
    workspaceOffline: offline,
    sessionError,
    identityConfirmed,
    verifyingIdentity,
    preservePageDuringVerification,
    verifySession,
    signOut,
  } = useAuth();
  const browserOnline = typeof navigator === "undefined" || navigator.onLine;
  const { segments } = useRoute();
  if (!me) return null;
  const first = segments[0];
  // App selects the local page or its explicit offline notice.
  const showOfflinePage = sessionOffline && !browserOnline;
  const current = (target: string) =>
    (first ?? "") === target ? "page" : undefined;
  return (
    <main className="shell">
      <header className="mast">
        <div className="top">
          <span className="wordmark">LEMMA</span>
          <nav className="nav primary" aria-label="Primary">
            <a className="nav-link" href="#/" aria-current={current("")}>
              Home
            </a>
            <a
              className="nav-link"
              href="#/atlas"
              aria-current={current("atlas")}
            >
              Atlas
            </a>
            <a
              className="nav-link"
              href="#/documents"
              aria-current={current("documents")}
            >
              Library
            </a>
            <a
              className="nav-link"
              href="#/agent"
              aria-current={current("agent")}
            >
              Agent
            </a>
          </nav>
          <div className="mast-actions">
            {offline && (
              <span className="offline-flag" role="status">
                Offline
              </span>
            )}
            <span className="mast-account">{me.name}</span>
            <a className="mast-link" href="#/settings">
              Settings
            </a>
            <button
              className="secondary"
              disabled={!identityConfirmed && !sessionOffline}
              onClick={() => void signOut()}
            >
              Sign out
            </button>
          </div>
        </div>
      </header>
      <div className="content">
        <ErrorBox message={sessionError} />
        {!identityConfirmed && (
          <button
            type="button"
            className="secondary"
            disabled={verifyingIdentity || !browserOnline}
            onClick={verifySession}
          >
            Retry session check
          </button>
        )}
        {verifyingIdentity && !sessionError && (
          <p role="status">Checking your session…</p>
        )}
        {identityConfirmed ||
        (preservePageDuringVerification && verifyingIdentity) ||
        showOfflinePage ? (
          children
        ) : (
          <p role="status">
            Private pages are unavailable until your session is confirmed.
          </p>
        )}
      </div>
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

/** Safe not-found for detail routes whose canonical ID is syntactically
 * invalid (F1.2): the URL is kept, no other entity is relabeled. */
function NotFound() {
  return (
    <div className="editorial-page">
      <div className="intro">
        <div className="kicker">Not found</div>
        <h1 className="editorial-title">Not found</h1>
        <p className="lede">
          This page does not exist or is not available to you.
        </p>
      </div>
    </div>
  );
}

/** Cold-offline stand-in for pages that would run private requests. */
function UnavailableNotice({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="editorial-page">
      <div className="intro">
        <div className="kicker">Offline</div>
        <h1 className="editorial-title">Unavailable offline</h1>
        <div className="notice" role="status">
          <p>
            <strong>{title}</strong> needs a connection. Downloaded lessons and
            this device's library stay available.
          </p>
          {children}
        </div>
      </div>
    </div>
  );
}

export function App() {
  const { me, loading, workspaceOffline: offline, sessionEpoch } = useAuth();
  const route = useRoute();
  const { segments } = route;

  const first = segments[0];
  const unknownRoute =
    first !== undefined && !Object.hasOwn(KNOWN_ROUTES, first);
  const bareRuns = first === "runs" && segments[1] === undefined;
  // A decoded separator (`%2F`, `%3F`, `%23`, `%5C`) inside any segment is
  // safe not-found here: pages interpolate segments into private API paths,
  // and an escaped separator must never construct one. The parser still
  // keeps it inside a single segment; the app just never dispatches it.
  const hasUnsafeSegment = segments.some((segment) => /[/?#\\]/.test(segment));

  useEffect(() => {
    // Nonsemantic redirects are canonicalized with a silent replace, so Back
    // never returns to a route that never existed. Preserves the root and
    // unknown-route fallback of the pre-F1 shell.
    if ((unknownRoute || bareRuns) && !hasUnsafeSegment) replaceRoute("/");
  }, [unknownRoute, bareRuns, hasUnsafeSegment]);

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

  const offlineOnly =
    offline && Object.hasOwn(OFFLINE_PRIVATE_PAGES, first ?? "");

  let page: ReactNode;
  if (hasUnsafeSegment) {
    page = <NotFound />;
  } else if (unknownRoute || bareRuns) {
    page = <HomePage />;
  } else if (first === "admin") {
    page =
      me.role !== "admin" ? (
        <AccessDenied />
      ) : offlineOnly ? (
        <UnavailableNotice title="Administration" />
      ) : (
        <AdminPanel />
      );
  } else if (first === "agent") {
    page = offlineOnly ? (
      <UnavailableNotice title="Agent conversations" />
    ) : (
      <AgentRoutePage />
    );
  } else if (first === "atlas") {
    page = route.notFound ? (
      <NotFound />
    ) : offlineOnly ? (
      <UnavailableNotice title="Atlas">
        <a className="row-link editorial-row" href="#/documents">
          Open Library
        </a>
      </UnavailableNotice>
    ) : (
      <AtlasPage />
    );
  } else if (first === "memory") {
    page = offlineOnly ? (
      <UnavailableNotice title="Personal memory" />
    ) : (
      <div className="editorial-page">
        <Breadcrumb
          parent={{ href: "#/settings", label: "Settings" }}
          current="Personal memory"
        />
        <MemoryPage
          key={segments[1] === "teaching-style" ? "soul" : "user"}
          initialKind={segments[1] === "teaching-style" ? "soul" : "user"}
        />
      </div>
    );
  } else if (first === "diagnose" || first === "history") {
    page = offlineOnly ? (
      <UnavailableNotice title="Diagnostics and run history" />
    ) : (
      <DiagnosticPage />
    );
  } else if (first === "runs" && segments[1]) {
    page = offline ? (
      <UnavailableNotice title="Run details" />
    ) : (
      <RunDetailPage key={segments[1]} runId={segments[1]} />
    );
  } else if (first === "settings") {
    page = <SettingsPage />;
  } else if (first === "documents") {
    if (segments[1] === "drafts") {
      page = segments[2] ? (
        offline ? (
          <UnavailableNotice title="Lesson drafts" />
        ) : (
          <DraftPage runId={segments[2]} />
        )
      ) : (
        <LibraryPage />
      );
    } else if (segments[1]) {
      page =
        segments.length === 2 ? (
          <DocumentPage id={segments[1]} />
        ) : (
          <NotFound />
        );
    } else {
      page = <LibraryPage />;
    }
  } else {
    page = <HomePage />;
  }

  return (
    <LearningSessionProvider
      key={`${me.id}:${sessionEpoch}`}
      sessionEpoch={sessionEpoch}
    >
      <AtlasCorrectionSession>
        <Shell>
          <RouteErrorBoundary resetKey={getRouteVisit()}>
            <Suspense fallback={<Spinner label="Loading page…" />}>
              {page}
            </Suspense>
          </RouteErrorBoundary>
        </Shell>
      </AtlasCorrectionSession>
    </LearningSessionProvider>
  );
}

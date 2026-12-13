import { useAuth } from "../auth";

/**
 * Secondary settings entry (P2.0-F): exposes the editable learner memory
 * documents (About me / USER.md, Teaching style / SOUL.md), account sign-out,
 * and the diagnostics/administration
 * secondary screens. No primary-navigation slot and no new backend surface.
 */
export function SettingsPage() {
  const { me, workspaceOffline: offline, signOut } = useAuth();
  if (!me) return null;
  return (
    <div className="editorial-page">
      <div className="intro">
        <div className="kicker">Your workspace</div>
        <h1 className="editorial-title">Settings</h1>
        <p className="lede">
          Manage what the agent knows about you and how it teaches.
        </p>
      </div>
      <div className="editorial-grid">
        <section className="editorial-section">
          <h2>Personal memory</h2>
          <a className="row-link editorial-row" href="#/memory">
            <strong>About me</strong>
            <small>USER.md · Interests, background, and preferences</small>
          </a>
          <a className="row-link editorial-row" href="#/memory/teaching-style">
            <strong>Teaching style</strong>
            <small>SOUL.md · Tone, depth, and feedback</small>
          </a>
        </section>

        <section className="editorial-section">
          <h2>Account</h2>
          <p>
            Signed in as {me.name}. Signing out clears private downloads on this
            device.
          </p>
          <div className="controls">
            <button type="button" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
          {offline && (
            <p className="muted small">
              Offline — About me, Teaching style, and run tools require a
              connection.
            </p>
          )}
        </section>

        <section className="editorial-section">
          <h2>Other settings</h2>
          <a className="row-link editorial-row" href="#/history">
            <strong>Run history</strong>
            <small>Open a previous run or inspect an error</small>
          </a>
          <a className="row-link editorial-row" href="#/diagnose">
            <strong>Diagnostics</strong>
            <small>Check the configured learning provider</small>
          </a>
          {me.role === "admin" && (
            <a className="row-link editorial-row" href="#/admin">
              <strong>Admin</strong>
              <small>Accounts, providers, models, and routing</small>
            </a>
          )}
        </section>
      </div>
    </div>
  );
}

import { useState, type FormEvent } from "react";
import { useAuth } from "../auth";
import { ErrorBox } from "../ui";

export function LoginPage() {
  const { signIn, loading, sessionError } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy || loading) return;
    setBusy(true);
    setError("");
    try {
      await signIn(email.trim(), password);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed");
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="login" onSubmit={onSubmit}>
        <p className="eyebrow">LEMMA</p>
        <h1>Sign in</h1>
        <p className="lede">Sign in with your workspace email.</p>
        <ErrorBox message={error || sessionError} />
        <label>
          Email
          <input
            type="email"
            value={email}
            autoComplete="username"
            autoFocus
            required
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            autoComplete="current-password"
            required
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <button type="submit" disabled={busy || loading}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        <p className="muted small">
          Session cookies enable same-origin authentication; nothing is stored
          in the browser.
        </p>
      </form>
      <footer>
        <span>Private by design.</span>
        <span>Built for careful learning.</span>
      </footer>
    </div>
  );
}

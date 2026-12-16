import { useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  ModelSummary,
  OpenRouterLoginStart,
  ProviderModelCatalogOption,
  ProviderPatch,
  ProviderSummary,
  ProviderTestResult,
} from "@lemma/contracts";
import { adminApi } from "../api";
import { formatDate } from "../format";
import type { AdminUser, RouteSummary } from "../types";
import { CAPABILITY_LABELS } from "../types";
import { Card, EmptyState, ErrorBox, Spinner } from "../ui";

type Tab = "users" | "providers" | "models" | "routes" | "health";

const TABS: Array<{ id: Tab; label: string }> = [
  { id: "users", label: "Accounts" },
  { id: "providers", label: "Providers" },
  { id: "models", label: "Models" },
  { id: "routes", label: "Routing" },
  { id: "health", label: "Health" },
];

export function AdminPanel() {
  const [tab, setTab] = useState<Tab>("users");
  return (
    <div className="stack">
      <nav className="tabs" aria-label="Administration sections">
        {TABS.map((t) => (
          <button
            key={t.id}
            className={tab === t.id ? "tab active" : "tab"}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </nav>
      {tab === "users" && <UsersTab />}
      {tab === "providers" && <ProvidersTab />}
      {tab === "models" && <ModelsTab />}
      {tab === "routes" && <RoutesTab />}
      {tab === "health" && <HealthTab />}
    </div>
  );
}

function useLoad<T>(load: () => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setData(await load());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load");
    } finally {
      setLoading(false);
    }
  }, [load]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  return { data, error, loading, refresh };
}

const capabilitySummary = (c: ModelSummary["capabilities"]) =>
  [
    c.text && "text",
    c.image && "image",
    c.tools && "tools",
    c.structured && "structured",
    c.audio && "audio",
  ]
    .filter(Boolean)
    .join(", ") || "none";
function isOpenRouterProvider(provider: ProviderSummary | undefined): boolean {
  if (provider?.protocol !== "openai_compatible") return false;
  try {
    const url = new URL(provider.baseUrl);
    return (
      url.origin === "https://openrouter.ai" &&
      (url.pathname === "/api/v1" || url.pathname === "/api/v1/")
    );
  } catch {
    return false;
  }
}

function UsersTab() {
  const { data: users, error, loading, refresh } = useLoad(adminApi.listUsers);
  return (
    <Card
      title="Accounts"
      actions={
        <button className="secondary" onClick={() => void refresh()}>
          Refresh
        </button>
      }
    >
      <ErrorBox message={error} />
      {loading ? (
        <Spinner label="Loading accounts…" />
      ) : (
        <UserTable users={users ?? []} onChanged={() => void refresh()} />
      )}
      <UserCreate onCreated={() => void refresh()} />
    </Card>
  );
}

function UserTable({
  users,
  onChanged,
}: {
  users: AdminUser[];
  onChanged: () => void;
}) {
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const [resetId, setResetId] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  async function run(
    id: string,
    op: () => Promise<unknown>,
    label: string,
  ): Promise<boolean> {
    setBusyId(id);
    setError("");
    try {
      await op();
      onChanged();
      if (id === resetId) setResetId("");
      return true;
    } catch (err) {
      setError(
        `${label} failed: ${err instanceof Error ? err.message : "error"}`,
      );
      return false;
    } finally {
      setBusyId("");
    }
  }

  const saveReset = async (id: string) => {
    if (newPassword.length < 12)
      return setError("Password must be at least 12 characters");
    if (!currentPassword)
      return setError("Confirm your administrator password");
    if (
      await run(
        id,
        () =>
          adminApi.resetPassword(id, {
            currentPassword,
            password: newPassword,
          }),
        "Password reset",
      )
    ) {
      setNewPassword("");
      setCurrentPassword("");
    }
  };

  if (users.length === 0)
    return <EmptyState message="No accounts created yet." />;
  return (
    <div className="stack">
      <ErrorBox message={error} />
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Status</th>
              <th>Created</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.name}</td>
                <td className="mono">{u.email}</td>
                <td>{u.role}</td>
                <td>{u.disabled ? "Disabled" : "Active"}</td>
                <td className="muted small">{formatDate(u.createdAt)}</td>
                <td className="row-actions">
                  <button
                    className="small danger"
                    disabled={busyId === u.id}
                    onClick={() =>
                      void run(
                        u.id,
                        () => adminApi.disableUser(u.id),
                        "Disable",
                      )
                    }
                  >
                    {busyId === u.id ? "…" : "Disable"}
                  </button>
                  <button
                    className="small"
                    disabled={busyId === u.id}
                    onClick={() => {
                      setResetId(resetId === u.id ? "" : u.id);
                      setCurrentPassword("");
                      setNewPassword("");
                    }}
                  >
                    Reset password
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {resetId && (
        <div className="inline-form">
          <input
            type="password"
            value={currentPassword}
            placeholder="Your administrator password"
            autoComplete="current-password"
            onChange={(e) => setCurrentPassword(e.target.value)}
          />
          <input
            type="password"
            value={newPassword}
            placeholder="New password"
            autoComplete="new-password"
            minLength={12}
            maxLength={128}
            onChange={(e) => setNewPassword(e.target.value)}
          />
          <button
            onClick={() => void saveReset(resetId)}
            disabled={busyId === resetId}
          >
            Save
          </button>
          <button
            className="secondary"
            onClick={() => {
              setResetId("");
              setCurrentPassword("");
              setNewPassword("");
            }}
          >
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}

function UserCreate({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<"admin" | "learner">("learner");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await adminApi.createUser({
        name: name.trim(),
        email: email.trim(),
        password,
        role,
      });
      setName("");
      setEmail("");
      setPassword("");
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create account");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="inline-form" onSubmit={submit}>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="Name"
        required
      />
      <input
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        type="email"
        placeholder="Email"
        required
      />
      <input
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        type="password"
        placeholder="Initial password"
        minLength={12}
        maxLength={128}
        required
      />
      <select
        value={role}
        onChange={(e) => setRole(e.target.value as "admin" | "learner")}
      >
        <option value="learner">Learner</option>
        <option value="admin">Admin</option>
      </select>
      <ErrorBox message={error} />
      <button type="submit" disabled={busy}>
        {busy ? "Creating…" : "Create account"}
      </button>
    </form>
  );
}

function ProvidersTab() {
  const {
    data: providers,
    error,
    loading,
    refresh,
  } = useLoad(adminApi.listProviders);
  return (
    <div className="stack">
      <Card
        title="Providers"
        actions={
          <button className="secondary" onClick={() => void refresh()}>
            Refresh
          </button>
        }
      >
        <ErrorBox message={error} />
        {loading ? (
          <Spinner label="Loading providers…" />
        ) : (
          providers &&
          providers.length === 0 && (
            <EmptyState message="No providers configured." />
          )
        )}
        {(providers ?? []).map((p) => (
          <ProviderRow
            key={p.id}
            provider={p}
            onChanged={() => void refresh()}
          />
        ))}
      </Card>
      <ProviderCreate onCreated={() => void refresh()} />
    </div>
  );
}

function ProviderRow({
  provider,
  onChanged,
}: {
  provider: ProviderSummary;
  onChanged: () => void;
}) {
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const [testResult, setTestResult] = useState<ProviderTestResult | null>(null);
  const [login, setLogin] = useState<OpenRouterLoginStart | null>(null);
  const [authorizationCode, setAuthorizationCode] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [loginMessage, setLoginMessage] = useState("");

  async function toggle() {
    setBusy(true);
    setError("");
    try {
      await adminApi.patchProvider(provider.id, { enabled: !provider.enabled });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update failed");
    } finally {
      setBusy(false);
    }
  }

  async function test() {
    setTesting(true);
    setError("");
    setTestResult(null);
    try {
      const result = await adminApi.testProvider(provider.id);
      setTestResult(result);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Test failed");
    } finally {
      setTesting(false);
    }
  }

  async function startOpenRouterSignIn() {
    setLoginBusy(true);
    setLoginError("");
    setLoginMessage("");
    try {
      setLogin(await adminApi.startOpenRouterLogin(provider.id));
      setAuthorizationCode("");
    } catch (err) {
      setLoginError(
        err instanceof Error
          ? err.message
          : "Could not start OpenRouter sign-in.",
      );
    } finally {
      setLoginBusy(false);
    }
  }

  async function finishOpenRouterSignIn() {
    if (!login) return;
    setLoginBusy(true);
    setLoginError("");
    setLoginMessage("");
    try {
      await adminApi.completeOpenRouterLogin(
        provider.id,
        login.loginId,
        authorizationCode,
      );
      setLogin(null);
      setAuthorizationCode("");
      setLoginMessage("OpenRouter connected. Credential stored securely.");
      onChanged();
    } catch (err) {
      setLoginError(
        err instanceof Error ? err.message : "OpenRouter sign-in failed.",
      );
    } finally {
      setLoginBusy(false);
    }
  }

  async function cancelOpenRouterSignIn() {
    if (!login) return;
    setLoginBusy(true);
    setLoginError("");
    try {
      await adminApi.cancelOpenRouterLogin(provider.id, login.loginId);
      setLogin(null);
      setAuthorizationCode("");
    } catch (err) {
      setLoginError(
        err instanceof Error ? err.message : "Could not cancel sign-in.",
      );
    } finally {
      setLoginBusy(false);
    }
  }

  return (
    <>
      <div className="row">
        <div className="row-main">
          <strong>{provider.name}</strong>
          <span className="muted small">
            {provider.protocol} · {provider.baseUrl ?? "native OpenAI"}
          </span>
          <span className="muted small">
            {provider.enabled ? "Enabled" : "Disabled"} ·{" "}
            {provider.keyless
              ? "Keyless"
              : provider.hasApiKey
                ? "API key set"
                : "No API key"}{" "}
            · health {provider.health}
            {provider.timeoutMs ? ` · ${provider.timeoutMs}ms timeout` : ""}
          </span>
          {provider.lastTestAt && (
            <span className="muted small">
              Last test {formatDate(provider.lastTestAt)}
            </span>
          )}
        </div>
        <div className="row-actions">
          <button
            className="small"
            disabled={busy || testing}
            onClick={() => void test()}
          >
            {testing ? "Testing…" : "Test"}
          </button>
          <button
            className="small secondary"
            disabled={busy || testing}
            onClick={() => setEditing((value) => !value)}
          >
            {editing ? "Close edit" : "Edit"}
          </button>
          <button
            className="small"
            disabled={busy || testing}
            onClick={() => void toggle()}
          >
            {provider.enabled ? "Disable" : "Enable"}
          </button>
        </div>
        {error && <p className="error">{error}</p>}
        {testResult && (
          <p className={testResult.ok ? "muted small" : "error"}>
            {testResult.message} · {testResult.latencyMs}ms
          </p>
        )}
      </div>
      {isOpenRouterProvider(provider) && (
        <div className="stack">
          {!login ? (
            <>
              {provider.hasApiKey && (
                <p className="muted small">
                  Completing sign-in replaces the currently stored key.
                </p>
              )}
              <button
                className="secondary"
                disabled={loginBusy}
                onClick={() => void startOpenRouterSignIn()}
              >
                {loginBusy
                  ? "Starting OpenRouter sign-in…"
                  : "Sign in with OpenRouter"}
              </button>
            </>
          ) : (
            <div className="stack">
              <a href={login.authorizationUrl} target="_blank" rel="noreferrer">
                Continue to OpenRouter
              </a>
              <p className="muted small">
                After approval, copy the authorization code or full redirect URL
                and paste it here. The Pi callback runs inside the server
                container and may not be reachable from this browser.
              </p>
              <label>
                Authorization code or redirect URL
                <input
                  type="password"
                  autoComplete="off"
                  value={authorizationCode}
                  onChange={(event) => setAuthorizationCode(event.target.value)}
                />
              </label>
              <div className="actions">
                <button
                  disabled={loginBusy || !authorizationCode.trim()}
                  onClick={() => void finishOpenRouterSignIn()}
                >
                  {loginBusy ? "Finishing sign-in…" : "Finish sign-in"}
                </button>
                <button
                  className="secondary"
                  disabled={loginBusy}
                  onClick={() => void cancelOpenRouterSignIn()}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
          {loginError && <ErrorBox message={loginError} />}
          {loginMessage && <p className="muted small">{loginMessage}</p>}
        </div>
      )}
      {editing && (
        <ProviderEdit
          provider={provider}
          onCancel={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            onChanged();
          }}
        />
      )}
    </>
  );
}

function ProviderEdit({
  provider,
  onCancel,
  onSaved,
}: {
  provider: ProviderSummary;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(provider.name);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? "");
  const [allowPrivateNetwork, setAllowPrivateNetwork] = useState(
    provider.protocol === "openai_compatible" && provider.allowPrivateNetwork,
  );
  const [timeoutMs, setTimeoutMs] = useState(String(provider.timeoutMs));
  const [apiKey, setApiKey] = useState("");
  const [keyless, setKeyless] = useState(provider.keyless);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const key = apiKey.trim();
    const patch: ProviderPatch = {
      name: name.trim(),
      timeoutMs: Number(timeoutMs),
      ...(provider.protocol === "openai_compatible"
        ? { baseUrl: baseUrl.trim(), allowPrivateNetwork }
        : {}),
      // Keyless is explicit: switching it on clears any stored key.
      ...(keyless
        ? { keyless: true, apiKey: null as null }
        : key
          ? { keyless: false, apiKey: key }
          : { keyless: false }),
    };
    try {
      await adminApi.patchProvider(provider.id, patch);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Update failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={`Edit ${provider.name}`}>
      <form className="inline-form" onSubmit={submit}>
        <label>
          Display name
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={100}
          />
        </label>
        {provider.protocol === "openai_compatible" && (
          <>
            <label>
              Base URL
              <input
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                type="url"
                required
              />
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={allowPrivateNetwork}
                onChange={(event) =>
                  setAllowPrivateNetwork(event.target.checked)
                }
              />
              Allow private network
            </label>
          </>
        )}
        <label>
          Timeout (ms)
          <input
            value={timeoutMs}
            onChange={(event) => setTimeoutMs(event.target.value)}
            type="number"
            min={1000}
            max={120000}
            required
          />
        </label>
        <label>
          Replace API key (optional)
          <input
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            type="password"
            autoComplete="new-password"
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={keyless}
            onChange={(event) => {
              setKeyless(event.target.checked);
              if (event.target.checked) setApiKey("");
            }}
          />
          Keyless (no API key — removes the stored key, sends no Authorization)
        </label>
        <p className="muted small">
          Leave the key blank to keep the current credential when not keyless.
        </p>
        <ErrorBox message={error} />
        <div className="actions">
          <button type="submit" disabled={busy}>
            {busy ? "Saving…" : "Save provider"}
          </button>
          <button
            className="secondary"
            type="button"
            onClick={onCancel}
            disabled={busy}
          >
            Cancel
          </button>
        </div>
      </form>
    </Card>
  );
}

type Protocol = "pi_native" | "openai_compatible";

function ProviderCreate({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<Protocol>("openai_compatible");
  const [baseUrl, setBaseUrl] = useState("");
  const [allowPrivateNetwork, setAllowPrivateNetwork] = useState(false);
  const [timeoutMs, setTimeoutMs] = useState("30000");
  const [apiKey, setApiKey] = useState("");
  const [keyless, setKeyless] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const key = apiKey.trim();
      const common = {
        name: name.trim(),
        enabled: true,
        timeoutMs: Number(timeoutMs),
        keyless,
        ...(key && !keyless ? { apiKey: key } : {}),
      };
      await adminApi.createProvider(
        protocol === "pi_native"
          ? { ...common, protocol: "pi_native", providerId: "openai" }
          : {
              ...common,
              protocol: "openai_compatible",
              providerId: null,
              baseUrl: baseUrl.trim(),
              allowPrivateNetwork,
            },
      );
      setName("");
      setBaseUrl("");
      setApiKey("");
      onCreated();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to create provider",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Add provider">
      <form className="inline-form" onSubmit={submit}>
        <select
          value={protocol}
          onChange={(e) => setProtocol(e.target.value as Protocol)}
        >
          <option value="openai_compatible">
            OpenAI-compatible (custom URL)
          </option>
          <option value="pi_native">Pi native (built-in OpenAI)</option>
        </select>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Name"
          required
        />
        {protocol === "pi_native" ? (
          <select value="openai" aria-label="Native provider" disabled>
            <option value="openai">openai</option>
          </select>
        ) : (
          <input
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder="Base URL"
            type="url"
            required
          />
        )}
        <input
          value={timeoutMs}
          onChange={(e) => setTimeoutMs(e.target.value)}
          placeholder="Timeout (ms)"
          type="number"
          min={1000}
          max={120000}
        />
        {!keyless && (
          <input
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="API key (optional)"
            type="password"
          />
        )}
        <label className="check">
          <input
            type="checkbox"
            checked={keyless}
            onChange={(e) => {
              setKeyless(e.target.checked);
              if (e.target.checked) setApiKey("");
            }}
          />
          Keyless (no API key)
        </label>
        {protocol === "openai_compatible" && (
          <label className="check">
            <input
              type="checkbox"
              checked={allowPrivateNetwork}
              onChange={(e) => setAllowPrivateNetwork(e.target.checked)}
            />
            Allow private network
          </label>
        )}
        <ErrorBox message={error} />
        <button type="submit" disabled={busy}>
          {busy ? "Adding…" : "Add provider"}
        </button>
      </form>
    </Card>
  );
}

function ModelsTab() {
  const {
    data: models,
    error,
    loading,
    refresh,
  } = useLoad(adminApi.listModels);
  return (
    <Card
      title="Models"
      actions={
        <button className="secondary" onClick={() => void refresh()}>
          Refresh
        </button>
      }
    >
      <ErrorBox message={error} />
      {loading ? (
        <Spinner label="Loading models…" />
      ) : (
        models &&
        models.length === 0 && <EmptyState message="No models registered." />
      )}
      {(models ?? []).map((m) => (
        <div className="row" key={m.id}>
          <div className="row-main">
            <strong>{m.displayName}</strong>
            <span className="muted small">
              <span className="mono">{m.modelId}</span> · provider{" "}
              {m.providerId}
            </span>
            <span className="muted small">
              capabilities {capabilitySummary(m.capabilities)}
              {m.contextLimit ? ` · context ${m.contextLimit}` : ""}
            </span>
          </div>
          <span>{m.enabled ? "Enabled" : "Disabled"}</span>
        </div>
      ))}
      <ModelCreate models={models ?? []} onCreated={() => void refresh()} />
    </Card>
  );
}

interface Caps {
  text: boolean;
  image: boolean;
  tools: boolean;
  structured: boolean;
  audio: boolean;
}

function ModelCreate({
  models,
  onCreated,
}: {
  models: ModelSummary[];
  onCreated: () => void;
}) {
  const { data: providers } = useLoad(adminApi.listProviders);
  const [providerId, setProviderId] = useState("");
  const [modelId, setModelId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [caps, setCaps] = useState<Caps>({
    text: true,
    image: false,
    tools: false,
    structured: false,
    audio: false,
  });
  const [contextLimit, setContextLimit] = useState("");
  const [outputLimit, setOutputLimit] = useState("");
  const [catalog, setCatalog] = useState<ProviderModelCatalogOption[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState("");
  const [catalogFilter, setCatalogFilter] = useState("");
  const [catalogRefresh, setCatalogRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const toggleCap = (key: keyof Caps) =>
    setCaps((prev) => ({ ...prev, [key]: !prev[key] }));
  const selectedProvider = providers?.find(
    (provider) => provider.id === providerId,
  );
  const isOpenRouter = isOpenRouterProvider(selectedProvider);
  const registeredIds = new Set(
    models
      .filter((model) => model.providerId === providerId)
      .map((model) => model.modelId),
  );
  const normalizedCatalogFilter = catalogFilter.trim().toLowerCase();
  const visibleCatalog = catalog.filter((model) =>
    `${model.displayName} ${model.modelId}`
      .toLowerCase()
      .includes(normalizedCatalogFilter),
  );

  useEffect(() => {
    setCatalog([]);
    setCatalogError("");
    if (!providerId || !isOpenRouter || !selectedProvider?.hasApiKey) {
      setCatalogLoading(false);
      return;
    }
    const controller = new AbortController();
    setCatalogLoading(true);
    void adminApi
      .listProviderModelCatalog(providerId, controller.signal)
      .then(setCatalog)
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setCatalogError(
            err instanceof Error
              ? err.message
              : "Failed to load OpenRouter models.",
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setCatalogLoading(false);
      });
    return () => controller.abort();
  }, [catalogRefresh, isOpenRouter, providerId, selectedProvider?.hasApiKey]);

  function chooseCatalogModel(modelId: string) {
    const model = catalog.find((candidate) => candidate.modelId === modelId);
    if (!model) return;
    setModelId(model.modelId);
    setDisplayName(model.displayName);
    setCaps(model.capabilities);
    setContextLimit(model.contextLimit?.toString() ?? "");
    setOutputLimit(model.outputLimit?.toString() ?? "");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!providerId) return setError("Choose a provider");
    setBusy(true);
    setError("");
    try {
      await adminApi.createModel({
        providerId,
        modelId: modelId.trim(),
        displayName: displayName.trim(),
        capabilities: caps,
        contextLimit: contextLimit.trim() ? Number(contextLimit) : null,
        outputLimit: outputLimit.trim() ? Number(outputLimit) : null,
      });
      setProviderId("");
      setModelId("");
      setDisplayName("");
      setContextLimit("");
      setOutputLimit("");
      setCatalogFilter("");
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to register model");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="inline-form" onSubmit={submit}>
      <select
        value={providerId}
        onChange={(e) => setProviderId(e.target.value)}
        required
      >
        <option value="">Provider…</option>
        {(providers ?? []).map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <input
        value={displayName}
        onChange={(e) => setDisplayName(e.target.value)}
        placeholder="Display name"
        required
      />
      <input
        value={modelId}
        onChange={(e) => setModelId(e.target.value)}
        placeholder="Model ID"
        required
      />
      {isOpenRouter && (
        <div className="stack openrouter-catalog">
          {catalog.length > 0 && (
            <label>
              Search available models
              <input
                type="search"
                value={catalogFilter}
                onChange={(event) => setCatalogFilter(event.target.value)}
                placeholder="Model name or ID"
              />
            </label>
          )}
          <label>
            OpenRouter model catalog
            <select
              aria-label="OpenRouter model catalog"
              value=""
              onChange={(event) => chooseCatalogModel(event.target.value)}
              disabled={!selectedProvider?.hasApiKey || catalogLoading}
            >
              <option value="">
                {catalogLoading ? "Loading models…" : "Choose a model…"}
              </option>
              {visibleCatalog.map((model) => {
                const registered = registeredIds.has(model.modelId);
                return (
                  <option
                    key={model.modelId}
                    value={model.modelId}
                    disabled={registered}
                  >
                    {model.displayName} — {model.modelId}
                    {registered ? " (registered)" : ""}
                  </option>
                );
              })}
            </select>
          </label>
          {selectedProvider?.hasApiKey ? (
            <button
              type="button"
              className="secondary"
              disabled={catalogLoading}
              onClick={() => setCatalogRefresh((value) => value + 1)}
            >
              {catalogLoading ? "Loading catalog…" : "Refresh model catalog"}
            </button>
          ) : (
            <p className="muted small">
              Set the OpenRouter API key in Providers to load available models.
            </p>
          )}
          {catalogError && <ErrorBox message={catalogError} />}
          {catalog.length > 0 && (
            <p className="muted small">
              {catalog.length} OpenRouter chat models available.
            </p>
          )}
        </div>
      )}
      <input
        value={contextLimit}
        onChange={(e) => setContextLimit(e.target.value)}
        placeholder="Context limit"
        type="number"
        min={1}
      />
      <input
        value={outputLimit}
        onChange={(e) => setOutputLimit(e.target.value)}
        placeholder="Output limit"
        type="number"
        min={1}
      />
      <fieldset className="check-row">
        <legend>Capabilities</legend>
        {(Object.keys(caps) as Array<keyof Caps>).map((key) => (
          <label className="check" key={key}>
            <input
              type="checkbox"
              checked={caps[key]}
              onChange={() => toggleCap(key)}
            />
            {key}
          </label>
        ))}
      </fieldset>
      <ErrorBox message={error} />
      <button type="submit" disabled={busy}>
        {busy ? "Registering…" : "Register model"}
      </button>
    </form>
  );
}

function RoutesTab() {
  const {
    data: routes,
    error,
    loading,
    refresh,
  } = useLoad(adminApi.listRoutes);
  const { data: models } = useLoad(adminApi.listModels);
  return (
    <Card
      title="Capability routing"
      actions={
        <button className="secondary" onClick={() => void refresh()}>
          Refresh
        </button>
      }
    >
      <p className="lede">
        Bind each capability to a model. Roles the server does not implement
        stay visibly unavailable and cannot be routed.
      </p>
      <ErrorBox message={error} />
      {loading ? (
        <Spinner label="Loading routes…" />
      ) : (
        routes &&
        routes.length === 0 && <EmptyState message="No routes reported." />
      )}
      {(routes ?? []).map((r) => (
        <RouteRow
          key={r.role}
          route={r}
          models={models ?? []}
          onChanged={() => void refresh()}
        />
      ))}
    </Card>
  );
}

function RouteRow({
  route,
  models,
  onChanged,
}: {
  route: RouteSummary;
  models: ModelSummary[];
  onChanged: () => void;
}) {
  const [modelId, setModelId] = useState(route.modelId ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    setBusy(true);
    setError("");
    try {
      await adminApi.setRoute(route.role, modelId || null);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to set route");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="row">
      <div className="row-main">
        <strong>{CAPABILITY_LABELS[route.role]}</strong>
        <span className="muted small">
          {route.implemented ? "Implemented" : "Not implemented — unavailable"}
          {route.modelName ? ` · currently ${route.modelName}` : ""}
        </span>
      </div>
      <select
        value={modelId}
        onChange={(e) => setModelId(e.target.value)}
        disabled={!route.implemented}
      >
        <option value="">Unbound (fail-safe)</option>
        {(models ?? []).map((m) => (
          <option key={m.id} value={m.id}>
            {m.displayName}
          </option>
        ))}
      </select>
      <button
        className="small"
        onClick={() => void save()}
        disabled={!route.implemented || busy}
      >
        {busy ? "Saving…" : "Save"}
      </button>
      <button
        className="small secondary"
        onClick={() => setModelId(route.modelId ?? "")}
        disabled={!route.implemented}
      >
        Reset
      </button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

function HealthTab() {
  const { data: health, error, loading, refresh } = useLoad(adminApi.health);
  if (loading) return <Spinner label="Checking health…" />;
  return (
    <Card
      title="Health"
      actions={
        <button className="secondary" onClick={() => void refresh()}>
          Re-check
        </button>
      }
    >
      <ErrorBox message={error} />
      {!health ? (
        <EmptyState message="Health check unavailable." />
      ) : (
        <div className="stack">
          <dl className="kv">
            <div>
              <dt>Status</dt>
              <dd>
                {health.status ?? (health.ok === false ? "degraded" : "ok")}
              </dd>
            </div>
            {health.checkedAt && (
              <div>
                <dt>Checked at</dt>
                <dd>{formatDate(health.checkedAt)}</dd>
              </div>
            )}
          </dl>
          <table>
            <thead>
              <tr>
                <th>Provider</th>
                <th>Status</th>
                <th>Latency</th>
              </tr>
            </thead>
            <tbody>
              {(health.providers ?? []).map((p) => (
                <tr key={p.id}>
                  <td>{p.name ?? p.id}</td>
                  <td>
                    {p.status ??
                      (p.ok ? "ok" : p.ok === false ? "unreachable" : "—")}
                  </td>
                  <td>
                    {p.latencyMs !== undefined ? `${p.latencyMs}ms` : "—"}
                  </td>
                </tr>
              ))}
              {(health.providers ?? []).length === 0 && (
                <tr>
                  <td colSpan={3} className="muted small">
                    No provider health reported.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

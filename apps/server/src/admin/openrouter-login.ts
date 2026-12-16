import { randomUUID } from "node:crypto";
import {
  createModels,
  InMemoryCredentialStore,
  type AuthInteraction,
  type Credential,
} from "@earendil-works/pi-ai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";

const LOGIN_TIMEOUT_MS = 5 * 60 * 1_000;
const MAX_ACTIVE_LOGINS = 8;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = (error) => rejectPromise(error);
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

interface LoginAttempt {
  id: string;
  adminId: string;
  providerId: string;
  controller: AbortController;
  authorizationUrl: Deferred<string>;
  authorizationCode: Deferred<string>;
  loginPromise: Promise<Credential>;
  completion?: Promise<string>;
  timer: ReturnType<typeof setTimeout>;
}

const attempts = new Map<string, LoginAttempt>();

function removeAttempt(attempt: LoginAttempt, abort: boolean): void {
  clearTimeout(attempt.timer);
  attempts.delete(attempt.id);
  if (abort && !attempt.controller.signal.aborted) {
    attempt.authorizationCode.reject(new Error("Login cancelled"));
    attempt.controller.abort(new Error("Login cancelled"));
  }
}

function loginFailure(): Error {
  return new Error("OpenRouter sign-in could not be completed. Start again.");
}

export async function beginOpenRouterLogin(
  adminId: string,
  providerId: string,
): Promise<{ loginId: string; authorizationUrl: string }> {
  if (attempts.size >= MAX_ACTIVE_LOGINS) {
    throw new Error("Too many OpenRouter sign-ins are in progress.");
  }

  const provider = openrouterProvider();
  const oauth = provider.auth.oauth;
  if (!oauth?.login)
    throw new Error("Pi OpenRouter OAuth login is unavailable.");

  const id = randomUUID();
  const controller = new AbortController();
  const authorizationUrl = deferred<string>();
  const authorizationCode = deferred<string>();
  const credentials = new InMemoryCredentialStore();
  const models = createModels({ credentials });
  models.setProvider(provider);

  const interaction: AuthInteraction = {
    signal: controller.signal,
    async prompt(prompt) {
      if (prompt.type !== "manual_code") {
        throw new Error("Unsupported OpenRouter login prompt.");
      }
      if (prompt.signal?.aborted) throw new Error("Login cancelled");
      if (!prompt.signal) return authorizationCode.promise;
      return new Promise<string>((resolve, reject) => {
        const onAbort = () => reject(new Error("Login cancelled"));
        prompt.signal!.addEventListener("abort", onAbort, { once: true });
        authorizationCode.promise.then(
          (code) => {
            prompt.signal?.removeEventListener("abort", onAbort);
            resolve(code);
          },
          (error: unknown) => {
            prompt.signal?.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    },
    notify(event) {
      if (event.type !== "auth_url") return;
      try {
        const url = new URL(event.url);
        if (
          url.origin !== "https://openrouter.ai" ||
          url.pathname !== "/auth"
        ) {
          authorizationUrl.reject(loginFailure());
          return;
        }
        authorizationUrl.resolve(url.toString());
      } catch {
        authorizationUrl.reject(loginFailure());
      }
    },
  };

  const loginPromise = models.login("openrouter", "oauth", interaction, {
    agentName: "LEMMA",
  });
  const timer = setTimeout(() => {
    authorizationCode.reject(new Error("Login expired"));
    controller.abort(new Error("Login expired"));
    const attempt = attempts.get(id);
    if (attempt) removeAttempt(attempt, false);
  }, LOGIN_TIMEOUT_MS);
  const attempt: LoginAttempt = {
    id,
    adminId,
    providerId,
    controller,
    authorizationUrl,
    authorizationCode,
    loginPromise,
    timer,
  };
  attempts.set(id, attempt);
  void loginPromise.catch(() => {
    authorizationUrl.reject(loginFailure());
    const current = attempts.get(id);
    if (current) removeAttempt(current, false);
  });

  try {
    const url = await authorizationUrl.promise;
    return { loginId: id, authorizationUrl: url };
  } catch {
    removeAttempt(attempt, true);
    throw loginFailure();
  }
}

export async function completeOpenRouterLogin(input: {
  loginId: string;
  adminId: string;
  providerId: string;
  authorizationCode: string;
}): Promise<string> {
  const attempt = attempts.get(input.loginId);
  if (
    !attempt ||
    attempt.adminId !== input.adminId ||
    attempt.providerId !== input.providerId
  ) {
    throw new Error("OpenRouter sign-in expired or unavailable. Start again.");
  }
  if (attempt.completion) return attempt.completion;

  attempt.authorizationCode.resolve(input.authorizationCode);
  attempt.completion = attempt.loginPromise
    .then((credential) => {
      if (credential.type !== "oauth" || !credential.access) {
        throw loginFailure();
      }
      if (credential.access.length > 4_096) throw loginFailure();
      return credential.access;
    })
    .catch(() => {
      throw loginFailure();
    })
    .finally(() => removeAttempt(attempt, false));
  return attempt.completion;
}

export function cancelOpenRouterLogin(input: {
  loginId: string;
  adminId: string;
  providerId: string;
}): boolean {
  const attempt = attempts.get(input.loginId);
  if (
    !attempt ||
    attempt.adminId !== input.adminId ||
    attempt.providerId !== input.providerId
  ) {
    return false;
  }
  removeAttempt(attempt, true);
  return true;
}

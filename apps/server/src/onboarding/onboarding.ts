import { Hono } from "hono";
import {
  onboardingStartResultSchema,
  onboardingStateSchema,
  startLearningConversationRequestSchema,
  tutorConversationSchema,
  type ConversationSubject,
} from "@lemma/contracts";
import { parseBody } from "../http/errors.js";
import type { AppContext } from "../app.js";
import type { AppEnv, SessionUser } from "../http/env.js";
import { makeRequireUser } from "../http/middleware.js";
import {
  completeOnboarding,
  getOnboardingState,
  restartOnboarding,
  skipOnboarding,
  startLearningConversation,
  startOnboarding,
  type OnboardingRepo,
} from "./onboarding-service.js";

function principalOf(user: SessionUser) {
  return { id: user.id, role: user.role };
}

/**
 * P2.0-E onboarding HTTP surface: the minimal authenticated routes to read
 * the explicit onboarding state and to start / resume / skip / complete the
 * conversational onboarding, plus starting an ordinary global learning
 * conversation. The owner always comes from the session. Onboarding is
 * optional and interruptible: 'start' resumes the active onboarding
 * conversation instead of creating a duplicate, and 'completed'/'skipped'
 * are explicit learner actions — completion is never inferred from USER.md.
 */
export function onboardingApi(ctx: AppContext): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  const requireUser = makeRequireUser(ctx.auth, ctx.config);
  app.use("*", requireUser);
  const repo: OnboardingRepo = { db: ctx.db };

  app.get("/", async (c) => {
    return c.json(
      onboardingStateSchema.parse(
        await getOnboardingState(repo, principalOf(c.get("user"))),
      ),
    );
  });

  app.post("/start", async (c) => {
    const result = await startOnboarding(repo, principalOf(c.get("user")));
    return c.json(onboardingStartResultSchema.parse(result));
  });

  // Deliberate recovery: a fresh onboarding conversation, repointing the
  // active state; the previous conversation (and its history) is preserved.
  app.post("/restart", async (c) => {
    const result = await restartOnboarding(repo, principalOf(c.get("user")));
    return c.json(onboardingStartResultSchema.parse(result));
  });

  app.post("/skip", async (c) => {
    return c.json(
      onboardingStateSchema.parse(
        await skipOnboarding(repo, principalOf(c.get("user"))),
      ),
    );
  });

  app.post("/complete", async (c) => {
    return c.json(
      onboardingStateSchema.parse(
        await completeOnboarding(repo, principalOf(c.get("user"))),
      ),
    );
  });

  // An ordinary learning conversation is global too; starting one never
  // touches the onboarding state (an existing learner opens a new domain
  // without restarting onboarding). P2.0-F: the Atlas CTA may attach the new
  // conversation to one of the learner's graph entities via the typed
  // subject; the server verifies existence and ownership (composite FK).
  app.post("/learning-conversation", async (c) => {
    // P2.0-F: the subject body is optional; a body-less start (the pre-F
    // Home/Agent first send) keeps working unchanged.
    let subject: ConversationSubject | undefined;
    const hasBody =
      c.req.header("content-type") !== undefined ||
      Number(c.req.header("content-length")) > 0 ||
      c.req.header("transfer-encoding") !== undefined;
    if (hasBody) {
      const body = await parseBody(c, startLearningConversationRequestSchema);
      if (!body.ok) return body.response;
      subject = body.value.subject;
    }
    const user = c.get("user");
    return c.json(
      tutorConversationSchema.parse(
        await startLearningConversation(repo, principalOf(user), subject),
      ),
      201,
    );
  });

  return app;
}

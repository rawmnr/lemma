import js from "@eslint/js";
import tseslint from "typescript-eslint";

/**
 * Bans per-test timeout overrides in e2e specs (test("...", { timeout: N })).
 * The historical mistake: a mega-test exceeded the 120s default and the fix was
 * to bump it to 300s (commit b91c3ee), hiding a slow monolith instead of
 * splitting it. Assertion timeouts (expect/locator options) are unaffected.
 */
const noE2eTestTimeoutOverride = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban per-test timeout overrides in Playwright specs; split the test instead.",
    },
    messages: {
      noTestTimeout:
        "Per-test timeout override on '{{callee}}' hides a slow or broken flow (this is how platform.spec.ts got a 300s bump instead of being split). Split the test into smaller ones under the default timeout; suite-wide timeouts belong in playwright.config.ts, not per-test.",
    },
    schema: [],
  },
  create(context) {
    function calleeName(callee) {
      if (callee.type === "Identifier") return callee.name;
      if (
        callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.object.type === "Identifier" &&
        callee.object.name === "test" &&
        callee.property.type === "Identifier"
      ) {
        return `test.${callee.property.name}`;
      }
      if (callee.type === "Identifier" && callee.name === "describe")
        return "describe";
      return null;
    }
    return {
      CallExpression(node) {
        const name = calleeName(node.callee);
        if (!name) return;
        for (const arg of node.arguments) {
          if (arg.type !== "ObjectExpression") continue;
          for (const prop of arg.properties) {
            if (
              prop.type === "Property" &&
              !prop.computed &&
              prop.key.type === "Identifier" &&
              prop.key.name === "timeout"
            ) {
              context.report({
                node: prop,
                messageId: "noTestTimeout",
                data: { callee: name },
              });
            }
          }
        }
      },
    };
  },
};

/**
 * Bans unbounded request-body JSON parsing in server route code
 * (`c.req.json()`, `c.req.raw.json()`, ...). The whole body is buffered before
 * any validation runs, which is the mistake fixed ad hoc per route in the past
 * (unbounded JSON bodies, oversized uploads parsed before rejection).
 */
const noUnboundedJsonBody = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require parseBody() so request bodies are capped before JSON.parse.",
    },
    messages: {
      unboundedJson:
        "Unbounded request body '{{callee}}': the whole body is buffered before validation. Use parseBody() from http/errors.js — it streams through readBoundedBody and rejects bodies over MAX_JSON_BODY_BYTES with 413 before JSON.parse.",
    },
    schema: [],
  },
  create(context) {
    const source = context.sourceCode ?? context.getSourceCode();
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression" || callee.computed) return;
        if (
          callee.property.type !== "Identifier" ||
          callee.property.name !== "json"
        )
          return;
        let obj = callee.object;
        if (
          obj.type === "MemberExpression" &&
          !obj.computed &&
          obj.property.type === "Identifier" &&
          obj.property.name === "raw"
        ) {
          obj = obj.object;
        }
        if (
          obj.type === "MemberExpression" &&
          !obj.computed &&
          obj.property.type === "Identifier" &&
          obj.property.name === "req"
        ) {
          context.report({
            node,
            messageId: "unboundedJson",
            data: { callee: source.getText(callee) },
          });
        }
      },
    };
  },
};

/**
 * Bans Math.random() in web app source. The historical use was generating
 * operation tokens for async boundaries, and Math.random tokens can collide
 * — the stale-callback cross-talk class fixed per PR (#11/#14). Tokens must
 * come from a Fence (apps/web/src/fence.ts) or crypto.randomUUID().
 */
const noMathRandomTokens = {
  meta: {
    type: "problem",
    docs: {
      description: "Ban Math.random() token generation in web source.",
    },
    messages: {
      noMathRandom:
        "Math.random() is banned here: operation tokens must come from a Fence (apps/web/src/fence.ts) or crypto.randomUUID(), so stale async completions are dropped by identity instead of by luck.",
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.object.type === "Identifier" &&
          callee.object.name === "Math" &&
          callee.property.type === "Identifier" &&
          callee.property.name === "random"
        ) {
          context.report({ node, messageId: "noMathRandom" });
        }
      },
    };
  },
};

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "apps/android/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    rules: { "no-undef": "off" },
  },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.ts", "**/*.test.tsx"],
    plugins: {
      lemma: { rules: { "no-math-random-tokens": noMathRandomTokens } },
    },
    rules: { "lemma/no-math-random-tokens": "error" },
  },
  {
    files: ["apps/server/src/**/*.ts"],
    ignores: ["**/*.test.ts", "**/dist/**"],
    plugins: {
      lemma: { rules: { "no-unbounded-json-body": noUnboundedJsonBody } },
    },
    rules: { "lemma/no-unbounded-json-body": "error" },
  },
  {
    files: ["apps/web/e2e/**/*.ts"],
    plugins: {
      lemma: {
        rules: { "no-e2e-test-timeout-override": noE2eTestTimeoutOverride },
      },
    },
    rules: { "lemma/no-e2e-test-timeout-override": "error" },
  },
);

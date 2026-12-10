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
    const source = context.sourceCode ?? context.getSourceCode();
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

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "apps/android/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    rules: { "no-undef": "off" },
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

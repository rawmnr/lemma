import js from "@eslint/js";
import tseslint from "typescript-eslint";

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

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "apps/android/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    rules: { "no-undef": "off" },
  },
  {
    files: ["apps/server/src/**/*.ts"],
    ignores: ["**/*.test.ts", "**/dist/**"],
    plugins: {
      lemma: { rules: { "no-unbounded-json-body": noUnboundedJsonBody } },
    },
    rules: { "lemma/no-unbounded-json-body": "error" },
  },
);

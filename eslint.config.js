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

/**
 * Bans direct finalizeRun(…, "failed", …) calls in worker code. The
 * historical mistake (PR #36 review finding R12): terminal failures were
 * finalized ad hoc in several places, so a reflection batch could be left
 * unreserved. All terminal failures must go through the ONE shared fenced
 * finalizer finalizeFailedRunTx, which reserves the batch atomically.
 */
const noDirectFinalizeFailed = {
  meta: {
    type: "problem",
    docs: {
      description:
        'Ban direct finalizeRun(…, "failed", …) in worker code; use finalizeFailedRunTx.',
    },
    messages: {
      noDirectFinalizeFailed:
        'Direct finalizeRun(…, "failed", …) bypasses the shared fenced failure finalizer (PR #36 R12): a reflection batch could be left unreserved. Use finalizeFailedRunTx(ctx, tx, ownerId, runId, errorCode, options) instead.',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "Identifier" || callee.name !== "finalizeRun")
          return;
        // status is the 4th positional argument (index 3)
        const statusArg = node.arguments[3];
        if (
          !statusArg ||
          statusArg.type !== "Literal" ||
          statusArg.value !== "failed"
        )
          return;
        // The ONE legitimate call site is inside the shared finalizer itself.
        let ancestor = node.parent;
        while (ancestor) {
          if (
            (ancestor.type === "FunctionDeclaration" ||
              ancestor.type === "FunctionExpression" ||
              ancestor.type === "ArrowFunctionExpression") &&
            ancestor.id &&
            ancestor.id.type === "Identifier" &&
            ancestor.id.name === "finalizeFailedRunTx"
          )
            return;
          ancestor = ancestor.parent;
        }
        context.report({ node, messageId: "noDirectFinalizeFailed" });
      },
    };
  },
};

/**
 * Bans filesystem-absence returns without an ENOENT guard. The historical
 * mistake (PR #36 review finding R13, fixed twice): a catch block returned
 * { kind: "absent" } for ANY filesystem error, so EACCES/EPERM/EIO on an
 * existing native database was silently treated as legitimate absence instead
 * of failing closed. Absence is ENOENT only — every other error must
 * propagate.
 */
const enoentOnlyFsAbsence = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Filesystem absence must be ENOENT-only; all other errors propagate.",
    },
    messages: {
      missingEnoentGuard:
        'This catch returns an absence value without checking for ENOENT (PR #36 R13): absence is ENOENT only — EACCES/EPERM/EIO/ENOTDIR/ELOOP and any other error on an existing path must propagate (fail closed), not be treated as absence. Add `if ((error as NodeJS.ErrnoException).code === "ENOENT") { return { kind: "absent" }; } throw error;`.',
    },
    schema: [],
  },
  create(context) {
    // Recursively collect all string literals and return statements in a node.
    function walk(node, acc) {
      if (!node || typeof node.type !== "string") return;
      if (node.type === "Literal" && typeof node.value === "string") {
        acc.strings.push(node.value);
      }
      if (node.type === "ReturnStatement") acc.returns.push(node);
      for (const key of Object.keys(node)) {
        if (key === "parent") continue;
        const child = node[key];
        if (Array.isArray(child)) {
          for (const c of child) walk(c, acc);
        } else if (child && typeof child.type === "string") {
          walk(child, acc);
        }
      }
    }
    // True when a return statement returns an object literal with kind:"absent".
    function isAbsenceReturn(ret) {
      const arg = ret.argument;
      if (!arg || arg.type !== "ObjectExpression") return false;
      return arg.properties.some(
        (p) =>
          p.type === "Property" &&
          !p.computed &&
          p.key.type === "Identifier" &&
          p.key.name === "kind" &&
          p.value.type === "Literal" &&
          p.value.value === "absent",
      );
    }
    return {
      CatchClause(node) {
        const acc = { strings: [], returns: [] };
        walk(node.body, acc);
        const hasAbsenceReturn = acc.returns.some(isAbsenceReturn);
        const hasEnoentGuard = acc.strings.includes("ENOENT");
        if (hasAbsenceReturn && !hasEnoentGuard) {
          context.report({ node, messageId: "missingEnoentGuard" });
        }
      },
    };
  },
};

/**
 * Bans JSON.parse in worker code. The historical mistake (PR #36 review
 * finding R14): the failure path parsed the untrusted run request to extract
 * reflection source ids for batch reservation, so a malformed payload could
 * skip reservation. Side-effecting writes must key on trusted database rows
 * (owner/run identity), never on parsing the request. All request parsing
 * happens at the admission boundary.
 */
const noJsonParseInWorker = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Ban JSON.parse in worker code — parse at the admission boundary, not in failure paths.",
    },
    messages: {
      noJsonParseInWorker:
        "JSON.parse is banned in worker code (PR #36 R14): side-effecting writes must key on trusted database rows, never on parsing the untrusted run request. Parse at the admission boundary instead.",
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
          callee.object.name === "JSON" &&
          callee.property.type === "Identifier" &&
          callee.property.name === "parse"
        ) {
          context.report({ node, messageId: "noJsonParseInWorker" });
        }
      },
    };
  },
};

// Single shared plugin definition — flat config forbids redefining the same
// plugin name in overlapping blocks, so every lemma/* rule lives here and is
// gated per-block via `rules`.
const lemmaPlugin = {
  rules: {
    "no-e2e-test-timeout-override": noE2eTestTimeoutOverride,
    "no-unbounded-json-body": noUnboundedJsonBody,
    "no-math-random-tokens": noMathRandomTokens,
    "no-direct-finalize-failed": noDirectFinalizeFailed,
    "enoent-only-fs-absence": enoentOnlyFsAbsence,
    "no-json-parse-in-worker": noJsonParseInWorker,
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
  { plugins: { lemma: lemmaPlugin } },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.ts", "**/*.test.tsx"],
    rules: { "lemma/no-math-random-tokens": "error" },
  },
  {
    files: ["apps/server/src/**/*.ts"],
    ignores: ["**/*.test.ts", "**/dist/**"],
    rules: { "lemma/no-unbounded-json-body": "error" },
  },
  {
    files: ["apps/web/e2e/**/*.ts"],
    rules: { "lemma/no-e2e-test-timeout-override": "error" },
  },
  {
    files: ["apps/server/src/worker/**/*.ts"],
    ignores: ["**/*.test.ts", "**/dist/**"],
    rules: {
      "lemma/no-direct-finalize-failed": "error",
      "lemma/enoent-only-fs-absence": "error",
      "lemma/no-json-parse-in-worker": "error",
    },
  },
  {
    files: ["apps/server/src/llm/**/*.ts"],
    ignores: ["**/*.test.ts", "**/dist/**"],
    rules: { "lemma/enoent-only-fs-absence": "error" },
  },
);

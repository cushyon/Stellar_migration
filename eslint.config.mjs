import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

// Built from parts, so that this file passes its own rule.
const BANNED_TEXT = [
  { pattern: new RegExp(String.fromCharCode(0x2014), "g"), messageId: "emDash" },
  { pattern: new RegExp(["on", "chain"].join("-"), "gi"), messageId: "hyphenInOnchain" },
];

const projectTextPlugin = {
  rules: {
    "no-banned-text": {
      meta: {
        type: "problem",
        schema: [],
        messages: {
          emDash: "Do not use the em dash. Use a plain hyphen.",
          hyphenInOnchain: 'Write "onchain" as one word, with no hyphen.',
        },
      },
      create(context) {
        const sourceCode = context.sourceCode;
        return {
          // Reads the full file: comments, code and strings.
          Program(node) {
            const text = sourceCode.getText();
            for (const { pattern, messageId } of BANNED_TEXT) {
              for (const match of text.matchAll(pattern)) {
                context.report({
                  node,
                  loc: {
                    start: sourceCode.getLocFromIndex(match.index),
                    end: sourceCode.getLocFromIndex(match.index + match[0].length),
                  },
                  messageId,
                });
              }
            }
          },
        };
      },
    },
  },
};

export default defineConfig(
  globalIgnores([".next/", "node_modules/", "next-env.d.ts"]),
  tseslint.configs.recommended,
  {
    files: ["**/*.{js,mjs,ts,tsx}"],
    plugins: { project: projectTextPlugin },
    rules: {
      "project/no-banned-text": "error",
      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-cond-assign": "error",
      "no-constant-binary-expression": "error",
      "no-debugger": "error",
      "no-dupe-else-if": "error",
      "no-duplicate-case": "error",
      "no-empty": "error",
      "no-fallthrough": "error",
      "no-self-assign": "error",
      "no-self-compare": "error",
      "no-unreachable": "error",
      "no-unsafe-finally": "error",
      "no-unsafe-optional-chaining": "error",
      "no-useless-catch": "error",
      "use-isnan": "error",
      "valid-typeof": "error",
    },
  },
  {
    files: ["*.config.js"],
    languageOptions: { sourceType: "commonjs" },
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
);

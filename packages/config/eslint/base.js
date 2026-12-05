// Shared ESLint flat config. Each package's eslint.config.js imports this
// and can append its own entries (e.g. React rules for the web client).
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
  // Never lint generated output.
  {
    ignores: ["**/dist/**", "**/.next/**", "**/coverage/**", "**/.turbo/**", "**/node_modules/**"],
  },

  js.configs.recommended,
  tseslint.configs.recommended,

  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      // Allow intentionally unused args/vars when prefixed with "_".
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // `import type { X }` for type-only imports: erased cleanly at build time.
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },

  // Must be last: turns off every rule that would fight with Prettier.
  prettier,
]);

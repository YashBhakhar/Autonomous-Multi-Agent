import nextPlugin from "@next/eslint-plugin-next";
import baseConfig from "@repo/config/eslint";
import reactHooks from "eslint-plugin-react-hooks";
import { defineConfig } from "eslint/config";
import globals from "globals";

// not eslint-config-next: its react/import/jsx-a11y plugins don't support ESLint 10 yet
export default defineConfig([
  baseConfig,
  { ignores: ["next-env.d.ts"] },
  nextPlugin.configs["core-web-vitals"],
  reactHooks.configs.flat.recommended,
  {
    files: ["src/**/*.tsx"],
    languageOptions: { globals: { ...globals.browser } },
  },
]);

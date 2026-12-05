import nextPlugin from "@next/eslint-plugin-next";
import baseConfig from "@repo/config/eslint";
import reactHooks from "eslint-plugin-react-hooks";
import { defineConfig } from "eslint/config";
import globals from "globals";

// Not `eslint-config-next`: it also pulls in eslint-plugin-react/import/jsx-a11y,
// which lag behind ESLint 10. These two plugins are the parts that matter here.
export default defineConfig([
  baseConfig,
  { ignores: ["next-env.d.ts"] },
  nextPlugin.configs["core-web-vitals"], // Next rules: <Link> not <a>, next/image, ...
  reactHooks.configs.flat.recommended, // rules of hooks + effect dependency checks
  {
    files: ["src/**/*.tsx"],
    languageOptions: { globals: { ...globals.browser } },
  },
]);

import baseConfig from "@repo/config/eslint";
import { defineConfig } from "eslint/config";

export default defineConfig([
  baseConfig,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        // without these, consistent-type-imports turns DI imports into `import type` and Nest sees Object
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      },
    },
  },
]);

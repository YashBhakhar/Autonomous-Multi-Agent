import baseConfig from "@repo/config/eslint";
import { defineConfig } from "eslint/config";

export default defineConfig([
  baseConfig,
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        // Mirror tsconfig. With these set, `consistent-type-imports` stops
        // turning `import { JobsService }` into `import type { JobsService }`
        // in decorated classes. A type-only import is erased at build time,
        // and Nest's DI would then see `Object` instead of the class.
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      },
    },
  },
]);

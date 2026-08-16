import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "coverage/**",
      "coverage-e2e/**",
      "*.config.*",
      "test/jest-e2e.json",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      // TypeScript already reports undefined identifiers at compile time;
      // ESLint's no-undef is not TS-aware and would flag jest/node globals.
      "no-undef": "off",
      // Common pragmatic relaxations for NestJS module code.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
      "@typescript-eslint/explicit-module-boundary-types": "off",
      "@typescript-eslint/interface-name-prefix": "off",
      // Express type augmentation (declare global { namespace Express ... })
      // is the only supported way to extend the Request interface; the rule
      // still flags runtime `namespace` usage.
      "@typescript-eslint/no-namespace": ["error", { "allowDeclarations": true }],
    },
  },
);

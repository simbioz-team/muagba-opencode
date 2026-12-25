import typescriptParser from "@typescript-eslint/parser"

export default [
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: { parser: typescriptParser },
  },
  {
    files: ["src/**/*.{ts,tsx}", "scripts/**/*.mjs"],
    rules: {
      "no-constant-binary-expression": "error",
      "no-dupe-keys": "error",
      "no-unreachable": "error",
    },
  },
]

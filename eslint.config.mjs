import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTypeScript from "eslint-config-next/typescript";

export default defineConfig([
  ...nextVitals,
  ...nextTypeScript,
  globalIgnores([
    ".next/**",
    ".next-preview/**",
    "node_modules/**",
    "outputs/**",
    "videos/**",
    "video_analysis/**",
    "assets/generated/**",
    "assets/vendor/**",
    "convex/_generated/**",
    "next-env.d.ts",
  ]),
  {
    rules: {
      // Existing boundary code validates unknown model and database payloads at
      // runtime. Keep that migration separate from introducing a useful lint gate.
      "@typescript-eslint/no-explicit-any": "off",
      // These stricter rules are useful migration targets, but enabling them as
      // errors would make the first CI baseline fail on pre-existing code.
      "@typescript-eslint/prefer-as-const": "off",
      "prefer-const": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },
  {
    files: ["convex/**/*.ts", "scripts/**/*.ts", "shared/**/*.ts", "worker/**/*.ts"],
    rules: {
      // The render grammar has domain helpers such as `useSingleZone`; they are
      // ordinary functions, not React hooks. React hook rules stay active in UI code.
      "react-hooks/rules-of-hooks": "off",
    },
  },
]);

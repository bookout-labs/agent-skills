# TypeScript Everywhere (Owner Ruling 2026-12-09)

Applies to **every agent** across all repos, skills, and local orchestration scripts:

- Write **TypeScript (`.ts`)**, never new `.mjs` or `.js` scripts — Node `v26` executes `.ts` files natively (`node script.ts`, `node --test file.test.ts`, ESM `import ... from "./mod.ts"`) with zero build step.
- Use erasable TypeScript syntax compatible with Node native type-stripping (types/interfaces/type annotations; avoid `enum` and parameter properties).
- Do not rewrite working legacy `.mjs` files unasked unless editing or replacing them; all new scripts and conversions use `.ts`.

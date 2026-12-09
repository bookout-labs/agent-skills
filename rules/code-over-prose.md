# Code Over Prose (Global Code-Writing Rule)

Applies to **every agent** in **every repository**:

- **Enforce, don't instruct.** Before adding a rule to `AGENTS.md`, a skill, or a markdown doc, check if a type, linter rule, database constraint, or test can enforce it in the existing check suite. If code can catch it, write the check — not prose.
- **Never restate code or types.** Do not document schemas, column lists, wire shapes, or behavior already explicit in source code and tests.
- **Fix recurring failures with tests or lints, never prose.** When a bug or review finding repeats, add a regression test, tighter type, or lint rule instead of another paragraph of instructions.
- **Every kept sentence must earn its context.** Keep agent-facing instructions limited to irreducible judgment calls and repo-wide boundaries that automated checks cannot catch.

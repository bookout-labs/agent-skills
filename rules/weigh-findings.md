# Weighing Review Findings

Applies to **every agent** (coordinators, reviewers, builders, checkers) in **every repository**:

- **Weigh before you report or act.** A severity label is not the weighing. Write one line per finding: `path / likelihood / cost -> fix or note`.
- **Path:** concrete inputs and state that reach the problem through the code as it actually is. A finding with no concrete path is a **`note`**.
- **Likelihood:** every run, some runs, or only after a named unusual event.
- **Cost:** wrong merge, lost work, halted run, wasted spend, or misleading text.
- **Severity = likelihood × cost**, not how bad a 0.001% worst-case scenario sounds at 200% intensity. A rare path with a cheap, visible cost is a **`note`**.
- **Notes never start a fix round.** Keep notes on the PR; do not dispatch or loop on them.
- **Scope boundary (T22):** Every fix brief carries a `FORBIDDEN` line — no new saved field, flag, guard, retry, or halt that the approved drawing or task doesn't name. A finding the drawing doesn't answer is a **`note`**, not a new requirement.
- **Anti-loop cap:** After 3 review rounds on the same family of finding, stop patching and question the premise.

# Current state at the pin

{{fill: one paragraph on what already exists at the base that this plan reuses}}

## Keep or drop

| Unit | Behavior and evidence at the pin | Disposition |
| --- | --- | --- |
| {{fill: unit}} | {{fill: what it does, with file:line}} | {{fill: keep, change or drop, and why}} |

## Source inventory

One row per kept unit (`present`) and per new unit (`absent`), as `id|repo|present or absent|path|extended regex`. The path must exist at the pin. `tw check-gate1` runs every row with `git grep -E` at the base in plan.json and proves the check with three negative controls. A row for another repository needs a `Pin:` line here, with that repository's label and full commit, and `--repo <label>=<checkout>` on the command. Run `tw lock` after changing rows.

Probe lock: 0 000000000000

```text
K-{{fill: kept unit}}|repo|present|{{fill: path}}|{{fill: regex}}
N-{{fill: new unit}}|repo|absent|{{fill: path}}|{{fill: regex}}
```

## Entry points at the pin

| Entry | Evidence |
| --- | --- |
| {{fill: route, job or screen}} | {{fill: file:line}} |

# Verification

`tw check-gate1 @@dir@@ --at <drawing commit>` checks the committed folder. Add `--board <board-dir>` for approval. Keep the receipt in the dispatch brief.

## Synthetic scenario

{{fill: starting identities, fixture version, initial state and how to reset it}}

Use one short sequence that could distinguish a complete build from a convincing demo. Give each required observation its own row, including refusals. Keep each checkpoint ID identical to its trace row ID. Cite steps in flows.md. Add or remove rows to fit. For the key example, put the same short phrase in Preview text and in a plain text span with data-checkpoint="S02" in index.html. Leave the other preview cells blank.

| Checkpoint | Step | Action | Expected | Preview text |
| --- | --- | --- | --- | --- |
| S01 | @@prefix@@-1 | {{fill: the real action}} | {{fill: exact response and saved state}} | |
| S02 | @@prefix@@-2 | {{fill: what the next person reads}} | {{fill: value after a fresh read, as shown in the picture}} | {{fill: short exact outcome shown to the owner}} |
| S03 | @@prefix@@-2 | {{fill: repeat with one significant condition changed}} | {{fill: refusal or changed result, plus what must remain untouched}} | |

## Checks on the integrated build

| Assertion | Step | How it is checked |
| --- | --- | --- |
| {{fill: shared contract or branch outside the scenario}} | {{fill: step}} | {{fill: command and observable evidence}} |

## After release

{{fill: read-only way to check the deployed change, who verifies it and when to stop or roll back}}

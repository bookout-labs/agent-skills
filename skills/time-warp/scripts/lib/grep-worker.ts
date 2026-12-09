// Reads a JSON list of probes on stdin, runs their `git grep` calls side by side, and prints one answer
// per probe in the same order. `grepMany` in git.ts is its only caller.

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { grepAnswer, grepArgs } from './git.ts';
import type { GrepJob, GrepResult } from './git.ts';

const jobs = JSON.parse(readFileSync(0, 'utf8')) as GrepJob[];
const answers: GrepResult[] = [];
let next = 0;

const probe = (job: GrepJob): Promise<GrepResult> => new Promise((settle) => {
  execFile('git', grepArgs(job), (error) => settle(grepAnswer(error ? error.code : 0)));
});

async function lane(): Promise<void> {
  while (next < jobs.length) {
    const index = next;
    next += 1;
    answers[index] = await probe(jobs[index]);
  }
}

await Promise.all(Array.from({ length: Math.min(jobs.length, availableParallelism()) }, lane));
process.stdout.write(JSON.stringify(answers));

#!/usr/bin/env node
// boundry: the Boundry developer CLI. `boundry help` lists the commands; docs/cli/design.md describes the model.
import { main } from "../src/cli/main.ts";

const code = await main(process.argv.slice(2), {
  out: (s) => process.stdout.write(s.endsWith("\n") ? s : s + "\n"),
  err: (s) => process.stderr.write(s.endsWith(" ") ? s : s + "\n"),
  stdin: process.stdin, env: process.env, fetch: globalThis.fetch,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)), cwd: process.cwd(),
});
process.exitCode = code;

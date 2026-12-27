// CLI-2: one catalogue; help, validation, completion and the MCP tool list are derived from it and agree with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { COMMANDS } from "../src/cli/catalogue.ts";
import { completionScript } from "../src/cli/completion.ts";
import { mcpTools, argvFor } from "../src/cli/mcp.ts";
import { main, EXIT } from "../src/cli/main.ts";

const require = createRequire(import.meta.url);
const Ajv = require("ajv");
const BIN = join(import.meta.dirname, "..", "bin", "boundry.ts");
const bin = (args: string[]) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, BOUNDRY_CONFIG_DIR: mkdtempSync(join(tmpdir(), "c-")) } });
const has = (sh: string) => spawnSync("sh", ["-c", `command -v ${sh}`]).status === 0;

async function run(args: string[]) {
  let out = "", err = "";
  const code = await main(args, { out: (s) => { out += s + "\n"; }, err: (s) => { err += s; }, stdin: Readable.from([]) as any,
    env: { BOUNDRY_CONFIG_DIR: mkdtempSync(join(tmpdir(), "c-")) }, fetch: (async () => { throw new Error("no network in this test"); }) as any, sleep: async () => {}, cwd: tmpdir() });
  return { code, out, err };
}

test("`boundry capability list --json` from the real binary validates against the published schema", () => {
  const r = bin(["capability", "list", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const ajv = new (Ajv.default ?? Ajv)({ allErrors: true, strict: true });
  const validate = ajv.compile(require("../schema/cli-catalogue.v1.schema.json"));
  const doc = JSON.parse(r.stdout);
  assert.ok(validate(doc), JSON.stringify(validate.errors));
  assert.equal(doc.commands.length, COMMANDS.length);
  assert.deepEqual(JSON.parse(bin(["help", "--json"]).stdout).commands, doc.commands, "help --json is the same catalogue");
});

test("every catalogued command is implemented (none falls through to the internal guard)", async () => {
  for (const c of COMMANDS) {
    if (c.path === "mcp") continue; // serves until stdin closes; covered in cli.test.ts
    const args = [...c.path.split(" "), ...c.args.filter((a) => a.required).map((a) => (a.name === "SHELL" ? "bash" : "x")), "--json"];
    const r = await run(args);
    assert.doesNotMatch(r.out, /"code":"internal"/, `${c.path}: ${r.out}`);
  }
});

test("validation comes from the catalogue: per-command flags, value sets, integer ranges, argument counts", async () => {
  assert.equal((await run(["ci", "run", "list", "--follow"])).code, EXIT.usage);
  assert.equal((await run(["ci", "run", "list", "--state", "weird"])).code, EXIT.usage);
  assert.equal((await run(["ci", "run", "list", "--limit", "0"])).code, EXIT.usage);
  assert.equal((await run(["ci", "run", "show"])).code, EXIT.usage);
  assert.equal((await run(["ci", "run", "show", "a", "b"])).code, EXIT.usage);
  assert.equal((await run(["ci", "run", "list", "--token", "x"])).code, EXIT.usage);
  assert.equal((await run(["completion", "tcsh"])).code, EXIT.usage);
});

test("MCP tools are exactly the catalogue's MCP commands, never take a URL, and write tools need confirm", () => {
  const tools = mcpTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), COMMANDS.filter((c) => c.mcp).map((c) => c.path.replace(/ /g, "_")).sort());
  for (const t of tools) {
    assert.ok(!("url" in t.inputSchema.properties), `${t.name} must not accept a URL`);
    const c = COMMANDS.find((x) => x.path.replace(/ /g, "_") === t.name)!;
    assert.equal(t.annotations.destructiveHint, c.effect === "write");
    if (c.effect === "write") assert.ok("confirm" in t.inputSchema.properties, t.name);
  }
  assert.deepEqual(argvFor("ci_run_cancel", { run: "r1", confirm: true }), ["ci", "run", "cancel", "r1", "--yes", "--json"]);
  assert.throws(() => argvFor("ci_artifact_get", { run: "r1", name: "a", output: "../../etc/x" }), /inside the working directory/);
  assert.throws(() => argvFor("ci_run_show", { run: "--url=http://evil" }), /does not start with '-'/);
  assert.throws(() => argvFor("ci_run_list", { url: "http://evil" }), /unknown argument url/);
});

const bashComplete = (script: string, words: string[]) => {
  const f = join(mkdtempSync(join(tmpdir(), "cb-")), "c.bash"); writeFileSync(f, script);
  const r = spawnSync("bash", ["-c", `source ${f}; COMP_WORDS=(${words.map((w) => `'${w}'`).join(" ")}); COMP_CWORD=${words.length - 1}; _boundry; printf '%s\\n' "\${COMPREPLY[@]}"`], { encoding: "utf8" });
  return r.stdout.split("\n").filter(Boolean);
};

test("bash completion, generated: every command path, every command's flags, value sets", () => {
  const s = completionScript("bash");
  for (const c of COMMANDS) {
    const parts = c.path.split(" ");
    const offered = bashComplete(s, ["boundry", ...parts.slice(0, -1), ""]);
    assert.ok(offered.includes(parts[parts.length - 1]), `${c.path}: ${offered}`);
    const flags = bashComplete(s, ["boundry", ...parts, ...c.args.filter((a) => a.required).map(() => "x"), "--"]);
    for (const f of c.flags) assert.ok(flags.includes(`--${f.name}`), `${c.path} --${f.name}: ${flags}`);
  }
  assert.deepEqual(bashComplete(s, ["boundry", "ci", "run", "list", "--state", ""]), ["running", "succeeded", "failed", "cancelled"]);
  assert.deepEqual(bashComplete(s, ["boundry", "ci", "run", "show", "run_1", "--"]), ["--url", "--json", "--help"], "a run id is not a command word");
});

test("zsh completion runs the same rules", { skip: !has("zsh") && "zsh is not installed" }, () => {
  const f = join(mkdtempSync(join(tmpdir(), "cz-")), "c.zsh"); writeFileSync(f, completionScript("zsh"));
  const r = spawnSync("zsh", ["-c", `source ${f}; setopt ksharrays; COMP_WORDS=(boundry ci pipeline check --kind ''); COMP_CWORD=5; _boundry; print -l -- "\${COMPREPLY[@]}"`], { encoding: "utf8" });
  assert.equal(r.stderr, "");
  assert.deepEqual(r.stdout.split("\n").filter(Boolean), ["push", "pull_request", "tag", "release", "schedule", "manual", "upstream"]);
});

test("fish completion offers the catalogue's words", { skip: !has("fish") && "fish is not installed" }, () => {
  const f = join(mkdtempSync(join(tmpdir(), "cf-")), "c.fish"); writeFileSync(f, completionScript("fish"));
  const words = (line: string) => spawnSync("fish", ["-c", `source ${f}; complete -C '${line}'`], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).map((l) => l.split("\t")[0]).sort();
  assert.deepEqual(words("boundry ci "), ["artifact", "job", "pipeline", "run"]);
  assert.deepEqual(words("boundry ci run list --state "), ["cancelled", "failed", "running", "succeeded"]);
  assert.deepEqual(words("boundry ci job logs r1 j --"), ["--attempt", "--follow", "--help", "--interval", "--json", "--url"]);
});

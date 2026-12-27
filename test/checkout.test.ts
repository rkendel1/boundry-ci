import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkout } from "../src/worker/agent.ts";

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : [p]; });

test("a job's checkout names its commit, is clean, and carries no credential or remote", async () => {
  const src = mkdtempSync(join(tmpdir(), "bci-src-"));
  git(src, "init", "-q"); writeFileSync(join(src, "a"), "1"); git(src, "add", "."); git(src, "commit", "-qm", "one");
  writeFileSync(join(src, "a"), "2"); git(src, "commit", "-qam", "two"); git(src, "update-server-info");
  const sha = git(src, "rev-parse", "HEAD");
  // Record that the credential really is sent, over HTTP, to a server that then hands over to a smart backend.
  const token = "AUTHORIZATION: basic c2VjcmV0LXRva2Vu"; let sent = false;
  const { GIT_EXEC } = { GIT_EXEC: execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim() };
  const { spawn } = await import("node:child_process");
  const srv = createServer((req, res) => {
    if (req.headers.authorization === "basic c2VjcmV0LXRva2Vu") sent = true;
    const [path, query = ""] = req.url!.split("?");
    const cgi = spawn(join(GIT_EXEC, "git-http-backend"), { env: { ...process.env, GIT_PROJECT_ROOT: src, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "", HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] ?? ""), GIT_PROTOCOL: String(req.headers["git-protocol"] ?? "") } });
    req.pipe(cgi.stdin); const out: Buffer[] = []; cgi.stdout.on("data", (d) => out.push(d));
    cgi.on("close", () => { const b = Buffer.concat(out); const i = b.indexOf("\r\n\r\n");
      for (const h of b.subarray(0, i).toString().split("\r\n")) { const k = h.indexOf(":"); if (/^status$/i.test(h.slice(0, k))) res.statusCode = parseInt(h.slice(k + 1)); else res.setHeader(h.slice(0, k), h.slice(k + 1).trim()); }
      res.end(b.subarray(i + 4)); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(srv.address() as any).port}/.git`;
    const ws = mkdtempSync(join(tmpdir(), "bci-ws-"));
    await checkout({ sha, checkout: { url, header: token } }, ws);
    assert.ok(sent, "the credential was used for the fetch");
    mkdirSync(join(ws, "boundry-in")); writeFileSync(join(ws, "boundry-in", "input.tar"), "x");
    assert.equal(git(ws, "rev-parse", "HEAD"), sha);
    assert.equal(git(ws, "status", "--porcelain"), "");
    assert.equal(git(ws, "log", "--format=%s"), "two", "only the one commit");
    assert.equal(git(ws, "remote"), "");
    for (const f of files(ws)) { const b = readFileSync(f).toString("latin1"); assert.ok(!/c2VjcmV0LXRva2Vu|127\.0\.0\.1/.test(b), f); }
  } finally { srv.close(); }
});

// AUTHZ-1: Boundry CI accepts AuthBoundry agent credentials as a policy enforcement point.
// The authority here answers exactly as authboundry/docs/AGENT-CREDENTIALS.md specifies (decision table, decision_id,
// fail_closed); test/authz-real.test.ts runs the same requests against a real AuthBoundry when one is provided.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { FeltDbProcess, makeCp, sha } from "./helpers.ts";
import { createControlServer } from "../src/control/http.ts";
import { ContentStore } from "../src/artifacts/cas.ts";
import { C, type ControlPlane, type RunRec } from "../src/control/core.ts";
import { AuthBoundryPep } from "../src/authz/authboundry.ts";
import { main, EXIT } from "../src/cli/main.ts";

const CHECK = "abc_ci01.checksecret";
const READER = "aga_reader01.readersecret", OPERATOR_AGENT = "aga_oper01.opersecret", REVOKED = "aga_gone01.gonesecret";
const ADMIN = "adm-" + "a".repeat(40);
const h = (s: string) => createHash("sha256").update(s).digest("hex");

// ── a contract-faithful authority ──
const agents: Record<string, { principal: string; scopes: string[]; grants: string[]; revoked?: boolean }> = {
  [READER]: { principal: "agent:reader", scopes: ["ci.run.read", "ci.artifact.read"], grants: ["ci.run.read", "ci.artifact.read", "ci.run.cancel"] },
  [OPERATOR_AGENT]: { principal: "agent:operator", scopes: ["ci.run.read", "ci.run.cancel", "ci.run.dispatch"], grants: ["ci.run.read", "ci.run.cancel", "ci.run.dispatch"] },
  [REVOKED]: { principal: "agent:gone", scopes: ["ci.run.read"], grants: ["ci.run.read"], revoked: true },
};
let mode: "normal" | "fail_closed" | "error500" | "allow_without_id" | "allow_other_capability" = "normal";
const seen: { headers: Record<string, string | string[] | undefined>; body: any }[] = [];
let n = 0;
const authority: Server = createServer(async (req, res) => {
  const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  const reply = (status: number, j: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
  const agentHdr = String(req.headers["x-authboundry-agent-credential"] ?? "");
  if (req.url === "/_authboundry/agent-credentials/self") {
    const a = agents[agentHdr];
    return a && !a.revoked ? reply(200, { credential: { application_id: "boundry-ci", principal_id: a.principal, scopes: a.scopes, expires_at: 1798400000 } }) : reply(401, { error: "unauthenticated", reason: "invalid_agent_credential" });
  }
  if (req.url !== "/_authboundry/authorize/check") return reply(404, { error: "unknown_route" });
  seen.push({ headers: req.headers, body });
  if (mode === "error500") return reply(500, { error: "internal" });
  if (req.headers["x-authboundry-check-credential"] !== CHECK) return reply(401, { error: "unauthenticated", reason: "check_credential_required" });
  const a = agents[agentHdr];
  if (!a) return reply(401, { error: "unauthenticated", reason: "invalid_agent_credential" });
  if (a.revoked) return reply(401, { error: "unauthenticated", reason: "agent_credential_revoked" });
  if (mode === "fail_closed") return reply(200, { decision: "deny", application_id: body.application_id, principal_id: a.principal, capability: body.capability, reason: "authority_unavailable", decision_source: "fail_closed" });
  const allowed = a.scopes.includes(body.capability) && a.grants.includes(body.capability);
  const reason = !a.scopes.includes(body.capability) ? "agent_credential_scope_denied" : allowed ? null : "no_grant";
  const out: any = { decision: allowed ? "allow" : "deny", application_id: body.application_id, principal_id: a.principal, capability: body.capability, reason, decision_source: "evaluator", decision_id: `dec_${++n}` };
  if (mode === "allow_without_id") { out.decision = "allow"; delete out.decision_id; }
  if (mode === "allow_other_capability") { out.decision = "allow"; out.capability = "ci.run.cancel"; }
  reply(200, out);
});

let db: FeltDbProcess, cp: ControlPlane, url: string, plain: string, authorityUrl: string;
const servers: Server[] = [];
let repo: string, runId: string;

before(async () => {
  await new Promise<void>((r) => authority.listen(0, "127.0.0.1", r));
  authorityUrl = `http://127.0.0.1:${(authority.address() as any).port}`;
  db = new FeltDbProcess(); await db.start();
  const made = makeCp(db); cp = made.cp;
  repo = `acme/authz-${process.pid}`;
  made.scm.files.set(`${repo}@${sha(1)}`, "version: 1\non: { push: {}, manual: {} }\njobs: { t: { image: alpine, steps: [{ run: x }] } }\n");
  made.scm.branches.set(`${repo}#main`, sha(1));
  runId = (await cp.intake({ provider: "github", deliveryId: "authz-1", kind: "push", repository: repo, ref: "refs/heads/main", sha: sha(1), trusted: true }))!.runId!;
  const cas = new ContentStore({ root: mkdtempSync(join(tmpdir(), "cas-")), minFreeBytes: 0 });
  const listen = async (authboundry?: AuthBoundryPep) => {
    const s = createControlServer({ cp, cas, webhookSecret: "x", operators: { [h(ADMIN)]: "alice" }, authboundry });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(s.address() as any).port}`;
  };
  url = await listen(new AuthBoundryPep({ url: authorityUrl, applicationId: "boundry-ci", checkCredential: CHECK, timeoutMs: 2000 }));
  plain = await listen();
});
after(async () => { for (const s of servers) s.close(); authority.close(); await db?.stop(); });
beforeEach(() => { mode = "normal"; seen.length = 0; });

const get = (base: string, path: string, token: string) => fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
const post = (base: string, path: string, token: string, body: unknown = {}) => fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

test("acceptance: an agent with only ci.run.read reads runs and is refused ci.run.cancel", async () => {
  assert.equal((await get(url, `/v1/runs/${runId}`, READER)).status, 200);
  assert.equal((await get(url, `/v1/runs?repository=${repo}`, READER)).status, 200);
  const cancel = await post(url, `/v1/runs/${runId}/cancel`, READER);
  assert.equal(cancel.status, 403);
  assert.match((await cancel.json()).error, /ci\.run\.cancel: agent_credential_scope_denied \(decision dec_\d+\)/);
  assert.equal((await cp.store.get<RunRec>(C.runs, runId))!.cancelRequested, false, "nothing changed");
});

test("Boundry CI sends exactly the documented request, and never names a principal", async () => {
  await get(url, `/v1/runs/${runId}`, READER);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers["x-authboundry-check-credential"], CHECK);
  assert.equal(seen[0].headers["x-authboundry-agent-credential"], READER);
  assert.deepEqual(seen[0].body, { application_id: "boundry-ci", capability: "ci.run.read", mode: "enforce" });
  // The agent credential also works in AuthBoundry's own header.
  assert.equal((await fetch(`${url}/v1/runs/${runId}`, { headers: { "x-authboundry-agent-credential": READER } })).status, 200);
});

test("every request is decided again: no cache, revocation applies to the next request", async () => {
  await get(url, `/v1/runs/${runId}`, READER);
  await get(url, `/v1/runs/${runId}`, READER);
  assert.equal(seen.length, 2);
  agents[READER].revoked = true;
  try {
    const r = await get(url, `/v1/runs/${runId}`, READER);
    assert.equal(r.status, 401);
    assert.match((await r.json()).error, /agent_credential_revoked/);
  } finally { agents[READER].revoked = false; }
});

test("fail closed: no allow from an unavailable, fail_closed, malformed or mismatched answer", async () => {
  for (const [m, status] of [["fail_closed", 503], ["error500", 503], ["allow_without_id", 403], ["allow_other_capability", 403]] as const) {
    mode = m;
    assert.equal((await get(url, `/v1/runs/${runId}`, READER)).status, status, m);
  }
  mode = "normal";
  const unreachable = createControlServer({ cp, cas: new ContentStore({ root: mkdtempSync(join(tmpdir(), "cas-")), minFreeBytes: 0 }), webhookSecret: "x", operators: {},
    authboundry: new AuthBoundryPep({ url: "http://127.0.0.1:9", applicationId: "boundry-ci", checkCredential: CHECK, timeoutMs: 500 }) });
  servers.push(unreachable);
  await new Promise<void>((r) => unreachable.listen(0, "127.0.0.1", r));
  assert.equal((await get(`http://127.0.0.1:${(unreachable.address() as any).port}`, `/v1/runs/${runId}`, READER)).status, 503);
  assert.equal((await get(url, `/v1/runs/${runId}`, "aga_nobody.x")).status, 401, "unknown credential");
  assert.equal((await get(url, `/v1/runs/${runId}`, "aga_not a credential")).status, 401, "malformed: refused without asking");
});

test("a deployment without AuthBoundry refuses agent credentials; operator tokens are unchanged", async () => {
  const r = await get(plain, `/v1/runs/${runId}`, READER);
  assert.equal(r.status, 401);
  assert.match((await r.json()).error, /not accepted by this deployment/);
  assert.equal((await get(url, `/v1/runs/${runId}`, ADMIN)).status, 200);
  assert.equal(seen.length, 0, "operator tokens never reach AuthBoundry");
});

test("diagnostics stay operator-only even for an agent AuthBoundry would allow", async () => {
  assert.equal((await get(url, "/v1/diag/summary", OPERATOR_AGENT)).status, 401);
});

test("the decision_id is stored with what the request changed", async () => {
  const d = await (await post(url, "/v1/dispatch", OPERATOR_AGENT, { repository: repo, branch: "main", requestId: "authz-dispatch" })).json() as { runId: string };
  assert.ok(d.runId);
  const ev = await (await get(url, `/v1/runs/${d.runId}/evidence`, ADMIN)).json() as any;
  assert.equal(ev.trigger.actor, "authboundry:agent:operator");
  assert.match(ev.trigger.decisionId, /^dec_\d+$/);
  assert.equal((await post(url, `/v1/runs/${d.runId}/cancel`, OPERATOR_AGENT)).status, 200);
  const run = await cp.store.get<RunRec & { cancelledBy: string; cancelDecisionId: string }>(C.runs, d.runId);
  assert.equal(run!.cancelledBy, "authboundry:agent:operator");
  assert.match(run!.cancelDecisionId, /^dec_\d+$/);
  assert.notEqual(run!.cancelDecisionId, ev.trigger.decisionId, "one decision per request");
});

test("the boundry CLI works with an agent credential, and its exit codes follow the authority", async () => {
  const run = async (args: string[]) => {
    let out = "";
    const code = await main([...args, "--json"], { out: (s) => { out += s; }, err: () => {}, stdin: Readable.from([]) as any,
      env: { BOUNDRY_CI_URL: url, BOUNDRY_CI_TOKEN: READER, BOUNDRY_CONFIG_DIR: mkdtempSync(join(tmpdir(), "c-")) }, fetch: globalThis.fetch, sleep: async () => {}, cwd: tmpdir() });
    return { code, json: JSON.parse(out) };
  };
  const st = await run(["auth", "status"]);
  assert.deepEqual([st.code, st.json.who, st.json.authority], [EXIT.done, "authboundry:agent:reader", "authboundry"]);
  assert.deepEqual(st.json.scopes, ["ci.run.read", "ci.artifact.read"]);
  const list = await run(["ci", "run", "list", "--repo", repo]);
  assert.equal(list.code, EXIT.done);
  assert.ok(list.json.some((r: any) => r.id === runId));
  const cancel = await run(["ci", "run", "cancel", runId, "--yes"]);
  assert.equal(cancel.code, EXIT.notAuthorized);
});

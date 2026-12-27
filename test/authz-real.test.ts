// AUTHZ-1 against a REAL AuthBoundry (not run by `npm test`). Needs a running fixture from authboundry's own test
// harness, which provisions the boundry-ci application, two agents, grants and real credentials:
//   authboundry: BCI_FIXTURE_OUT=/tmp/fx.json cargo test -p <server crate> --test agent_credentials boundry_ci_fixture -- --ignored
//   boundry-ci:  BCI_AUTHBOUNDRY_FIXTURE=/tmp/fx.json FELTDB_SERVER_BIN=… node --test test/authz-real.test.ts
// The fixture's source is kept in docs/research/evidence/authboundry-fixture.rs.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeltDbProcess, makeCp, sha } from "./helpers.ts";
import { createControlServer } from "../src/control/http.ts";
import { ContentStore } from "../src/artifacts/cas.ts";
import { C, type ControlPlane, type RunRec } from "../src/control/core.ts";
import { AuthBoundryPep } from "../src/authz/authboundry.ts";

const FIXTURE = process.env.BCI_AUTHBOUNDRY_FIXTURE;
const skip = !FIXTURE || !existsSync(FIXTURE) ? "set BCI_AUTHBOUNDRY_FIXTURE to a running authboundry fixture" : false;
let fx: { url: string; application: string; check: string; reader: string; readerCredentialId: string; operator: string; owner: string };
let db: FeltDbProcess, cp: ControlPlane, url: string, server: ReturnType<typeof createControlServer>, runId: string, repo: string;
const log: { msg: string; f: any }[] = [];

before(async () => {
  if (skip) return;
  fx = JSON.parse(readFileSync(FIXTURE!, "utf8"));
  db = new FeltDbProcess(); await db.start();
  const made = makeCp(db); cp = made.cp;
  repo = `acme/real-${process.pid}`;
  made.scm.files.set(`${repo}@${sha(7)}`, "version: 1\non: { push: {}, manual: {} }\njobs: { t: { image: alpine, steps: [{ run: x }] } }\n");
  made.scm.branches.set(`${repo}#main`, sha(7));
  runId = (await cp.intake({ provider: "github", deliveryId: "real-1", kind: "push", repository: repo, ref: "refs/heads/main", sha: sha(7), trusted: true }))!.runId!;
  server = createControlServer({ cp, cas: new ContentStore({ root: mkdtempSync(join(tmpdir(), "cas-")), minFreeBytes: 0 }), webhookSecret: "x", operators: {},
    log: (msg, f) => log.push({ msg, f }),
    authboundry: new AuthBoundryPep({ url: fx.url, applicationId: fx.application, checkCredential: fx.check }) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(async () => { server?.close(); await db?.stop(); if (FIXTURE && !skip) writeFileSync(FIXTURE.replace(/\.json$/, ".stop"), ""); });

const get = (path: string, token: string) => fetch(url + path, { headers: { authorization: `Bearer ${token}` } });
const post = (path: string, token: string, body: unknown = {}) => fetch(url + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });

test("real authority: ci.run.read allows reads; ci.run.cancel outside the credential's scopes is denied with a decision_id", { skip }, async () => {
  assert.equal((await get(`/v1/runs/${runId}`, fx.reader)).status, 200);
  const allow = log.find((l) => l.msg === "authz" && l.f.allowed);
  assert.match(allow!.f.decisionId, /\S/, "an allow carries AuthBoundry's decision_id");
  const r = await post(`/v1/runs/${runId}/cancel`, fx.reader);
  assert.equal(r.status, 403);
  const msg = (await r.json()).error;
  assert.match(msg, /ci\.run\.cancel: agent_credential_scope_denied \(decision \S+\)/, msg);
  assert.equal((await cp.store.get<RunRec>(C.runs, runId))!.cancelRequested, false);
});

test("real authority: whoami introspects the credential", { skip }, async () => {
  const me = await (await get("/v1/whoami", fx.reader)).json() as any;
  assert.equal(me.who, "authboundry:agent:ci-reader");
  assert.deepEqual([...me.scopes].sort(), ["ci.artifact.read", "ci.run.read"]);
});

test("real authority: an allowed cancel stores the decision_id with the run", { skip }, async () => {
  assert.equal((await post(`/v1/runs/${runId}/cancel`, fx.operator)).status, 200);
  const run = await cp.store.get<RunRec & { cancelledBy: string; cancelDecisionId: string }>(C.runs, runId);
  assert.equal(run!.cancelledBy, "authboundry:agent:ci-operator");
  assert.match(run!.cancelDecisionId, /\S/);
});

test("real authority: a revoked credential is refused on the next request", { skip }, async () => {
  const rv = await fetch(`${fx.url}/_authboundry/control-plane/applications/${fx.application}/agent-credentials/${fx.readerCredentialId}/revoke`,
    { method: "POST", headers: { "x-authboundry-session": fx.owner, "content-type": "application/json" }, body: "{}" });
  assert.equal(rv.status, 200, await rv.text());
  const r = await get(`/v1/runs/${runId}`, fx.reader);
  assert.equal(r.status, 401);
  assert.match((await r.json()).error, /agent_credential_revoked/);
});

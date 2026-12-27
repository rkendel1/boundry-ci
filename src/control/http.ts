// Control-plane HTTP API (node:http, no framework).
//   POST /webhooks/github                         GitHub App webhook (HMAC verified)
//   POST /v1/worker/register|lease                worker bearer token
//   POST /v1/attempts/:id/start|heartbeat|logs|complete
//   PUT  /v1/artifacts/sha256/:hex                worker bearer token, content-addressed upload
//   GET  /v1/whoami  /v1/runs?repository=&sha=&state=&limit=                         operator bearer token
//   GET  /v1/runs/:id  /v1/runs/:id/jobs  /v1/attempts/:id/log
//   POST /v1/runs/:id/cancel  /v1/jobs/:id/approve  /v1/dispatch    operator bearer token
//   GET  /healthz  /readyz
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { timingSafeEqual, createHash, randomUUID, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { ControlPlane, C, artifactIdOf, type JobRec, type AttemptRec, AuthorityError, NotFound, Conflict, type WorkerRec, type RunRec } from "./core.ts";
import { ContentStore, DigestMismatch, StorageExhausted, TooLarge } from "../artifacts/cas.ts";
import { verifyWebhookSignature, normalizeGithubEvent } from "../scm/github.ts";
import { PreconditionFailed, StoreUnavailable } from "../store/feltdb.ts";
import { AuthBoundryPep, CI_CAPABILITIES as CAP, type CiCapability } from "../authz/authboundry.ts";

export interface HttpOptions {
  cp: ControlPlane;
  cas: ContentStore;
  webhookSecret: string;
  /**
   * sha256 hex of operator tokens -> identity, or identity + scopes. A bare identity means scope "admin".
   * Scopes: admin (everything), executions:submit (POST /v1/executions), runs:read (runs, jobs, statuses, logs,
   * evidence), artifacts:read (artifact bytes), runs:read-all (read every run, log and artifact; no writes).
   * A token with neither admin nor runs:read-all reads only runs it submitted.
   */
  operators: Record<string, string | { who: string; scopes: string[] }>;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  /** Digest-pinned image used by deployment canaries. */
  canaryImage?: string;
  revision?: string;
  /**
   * AuthBoundry enforcement (backlog AUTHZ-1). When set, a caller may present an AuthBoundry agent credential
   * (`Authorization: Bearer aga_…` or `x-authboundry-agent-credential`); every such request is decided by AuthBoundry
   * for the route's capability, and the decision_id is logged and stored on what the request changes.
   */
  authboundry?: AuthBoundryPep;
}

/** Operator-token scope that stands for each capability (an admin token satisfies all). */
const OPERATOR_SCOPE: Record<CiCapability, string> = {
  "ci.run.read": "runs:read", "ci.artifact.read": "artifacts:read", "ci.execution.submit": "executions:submit",
  "ci.run.cancel": "admin", "ci.job.approve": "admin", "ci.run.dispatch": "admin",
};
/** Who is asking, as established for one request. */
interface Principal { who: string; kind: "operator" | "agent"; admin: boolean; decisionId: string | null; seesAllRuns: boolean }
/** An operator scope that reads every run, log and artifact and changes nothing (investigation, parity checks). */
const READ_ALL = "runs:read-all";
const READ_CAPS = new Set<CiCapability>(["ci.run.read", "ci.artifact.read"]);

class HttpError extends Error { readonly status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }

const MAX_JSON = 512 * 1024;

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, obj: unknown) {
  const b = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(b) });
  res.end(b);
}

const bearer = (req: IncomingMessage) => {
  const h = req.headers.authorization ?? "";
  return h.startsWith("Bearer ") ? h.slice(7) : "";
};

export function createControlServer(o: HttpOptions): Server {
  const { cp, cas } = o;
  const log = o.log ?? (() => {});

  const worker = async (req: IncomingMessage): Promise<WorkerRec> => {
    const t = bearer(req);
    if (!t) throw new HttpError(401, "worker token required");
    try { return await cp.authenticateWorker(t); } catch { throw new HttpError(401, "invalid worker token"); }
  };
  const caller = (req: IncomingMessage): { who: string; scopes: string[] } => {
    const t = bearer(req);
    const h = createHash("sha256").update(t).digest("hex");
    for (const [hash, v] of Object.entries(o.operators)) {
      if (t && hash.length === h.length && timingSafeEqual(Buffer.from(hash), Buffer.from(h))) return typeof v === "string" ? { who: v, scopes: ["admin"] } : v;
    }
    throw new HttpError(401, "operator token required");
  };
  /** Authenticate and require a scope ("admin" satisfies every scope). */
  const operator = (req: IncomingMessage, scope = "admin"): string => {
    const c = caller(req);
    if (!c.scopes.includes("admin") && !c.scopes.includes(scope)) throw new HttpError(403, `token for ${c.who} lacks scope ${scope}`);
    return c.who;
  };
  const agentCredential = (req: IncomingMessage): string | null => {
    const h = req.headers["x-authboundry-agent-credential"];
    if (typeof h === "string" && h) return h;
    const t = bearer(req);
    return t.startsWith("aga_") ? t : null;
  };
  /**
   * Establish who may do `cap`. Operator tokens keep their scopes. An AuthBoundry agent credential gets exactly what
   * AuthBoundry decides now for this capability; nothing is cached, and anything but an explicit allow is refused.
   */
  const authorize = async (req: IncomingMessage, cap: CiCapability): Promise<Principal> => {
    const agent = agentCredential(req);
    if (agent) {
      if (!o.authboundry) throw new HttpError(401, "AuthBoundry agent credentials are not accepted by this deployment");
      const d = await o.authboundry.decide(agent, cap);
      log("authz", { authority: "authboundry", capability: cap, allowed: d.allowed, decisionId: d.decisionId, ...(d.allowed ? { who: d.who } : { reason: d.reason }) });
      if (!d.allowed) throw new HttpError(d.status, `${cap}: ${d.reason}${d.decisionId ? ` (decision ${d.decisionId})` : ""}`);
      return { who: d.who, kind: "agent", admin: false, decisionId: d.decisionId, seesAllRuns: true };
    }
    const c = caller(req);
    const admin = c.scopes.includes("admin");
    const readAll = c.scopes.includes(READ_ALL) && READ_CAPS.has(cap);
    if (!admin && !readAll && !c.scopes.includes(OPERATOR_SCOPE[cap])) throw new HttpError(403, `token for ${c.who} lacks scope ${OPERATOR_SCOPE[cap]}`);
    return { who: c.who, kind: "operator", admin, decisionId: null, seesAllRuns: admin || readAll };
  };
  /**
   * Read a run. A non-admin operator token reads only the runs it submitted (the triggering event names it as actor);
   * an agent reads what its AuthBoundry grant for the capability allows.
   */
  const ownRun = async (req: IncomingMessage, runId: string, cap: CiCapability, who?: Principal): Promise<RunRec> => {
    const pr = who ?? await authorize(req, cap);
    const r = await cp.store.get<RunRec>(C.runs, runId);
    if (!r) throw new HttpError(404, "not found");
    if (!pr.seesAllRuns && (r as RunRec & { actor?: string | null }).actor !== pr.who) throw new HttpError(404, "not found");
    return r;
  };
  const json = async (req: IncomingMessage) => {
    const b = await readBody(req, MAX_JSON);
    try { return b.length ? JSON.parse(b.toString("utf8")) : {}; } catch { throw new HttpError(400, "invalid JSON"); }
  };

  const startedAt = new Date().toISOString();
  const revision = o.revision ?? process.env.BCI_REVISION ?? "unknown";

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname;
    const m = (re: RegExp) => re.exec(p);
    try {
      if (req.method === "GET" && p === "/healthz") return send(res, 200, { ok: true });
      if (req.method === "GET" && p === "/readyz") return send(res, (await cp.store.ready()) ? 200 : 503, { feltdb: await cp.store.ready() });

      // ── diagnostics (operator token) ──
      if (req.method === "GET" && p === "/v1/diag/version") { operator(req); return send(res, 200, { revision, startedAt, pid: process.pid }); }
      if (req.method === "POST" && p === "/v1/diag/probe") {
        operator(req);
        const store = await cp.probeStore();
        const blob = randomBytes(64 * 1024);
        const hex = createHash("sha256").update(blob).digest("hex");
        const t = performance.now();
        await cas.put(Readable.from([blob]), hex, blob.length);
        const verified = await cas.verify(hex);
        const chunks: Buffer[] = [];
        for await (const c of cas.open(hex)) chunks.push(c as Buffer);
        const readBack = Buffer.concat(chunks).equals(blob);
        cas.removeProbe(hex);
        const casReport = { writeVerifyReadMs: +(performance.now() - t).toFixed(1), verified, readBack, freeBytes: cas.freeBytes() };
        const ok = verified && readBack && Object.values(store.collections).every(Boolean);
        return send(res, ok ? 200 : 500, { ok, revision, feltdb: store, cas: casReport });
      }
      if (req.method === "POST" && p === "/v1/diag/canary") {
        operator(req);
        if (!o.canaryImage) throw new HttpError(409, "no canary image configured (BCI_CANARY_IMAGE)");
        return send(res, 201, { runId: await cp.createCanary(o.canaryImage) });
      }
      if (req.method === "GET" && p === "/v1/diag/summary") {
        operator(req); // read-only: queries only, never writes
        const now = cp.now();
        const workers = (await cp.store.query<WorkerRec>(C.workers, [], { limit: 200 })).map((w) => ({
          id: w.id, disabled: w.disabled, capabilities: w.capabilities, revision: (w.resources as any)?.revision ?? null,
          lastSeenSecondsAgo: w.lastHeartbeatAt ? Math.round((now - w.lastHeartbeatAt) / 1000) : null,
        }));
        const jobs: Record<string, number> = {};
        for (const st of ["waiting", "awaiting_approval", "queued", "leased", "running"]) jobs[st] = (await cp.store.query<JobRec>(C.jobs, [{ field: "state", eq: st }], { limit: 1000 })).length;
        const pending = await cp.store.query(C.outbox, [{ field: "delivered", eq: false }], { limit: 1000, orderBy: [{ field: "createdAt", direction: "asc" }] });
        const failing = pending.filter((x: any) => x.attempts > 0);
        return send(res, 200, {
          revision, startedAt, feltdbReady: await cp.store.ready(), casFreeBytes: cas.freeBytes(), workers, activeJobs: jobs,
          statusOutbox: {
            pending: pending.length, failing: failing.length,
            oldestPendingSecondsAgo: pending.length ? Math.round((now - (pending[0] as any).createdAt) / 1000) : null,
            recentFailures: failing.slice(-10).map((x: any) => ({ repository: x.repository, sha: x.sha, context: x.context, state: x.state, attempts: x.attempts, lastError: x.lastError ?? null })),
          },
        });
      }

      if (req.method === "POST" && p === "/webhooks/github") {
        const raw = await readBody(req, 25 * 1024 * 1024);
        if (!verifyWebhookSignature(o.webhookSecret, raw, req.headers["x-hub-signature-256"] as string | undefined)) throw new HttpError(401, "bad signature");
        const delivery = String(req.headers["x-github-delivery"] ?? "");
        const event = String(req.headers["x-github-event"] ?? "");
        let payload: unknown;
        try { payload = JSON.parse(raw.toString("utf8")); } catch { throw new HttpError(400, "invalid JSON"); }
        const ev = normalizeGithubEvent(event, delivery, payload);
        if (!ev) return send(res, 202, { ignored: true, event });
        const r = await cp.intake(ev);
        log("intake", { delivery, event, repository: ev.repository, ...r });
        return send(res, r.duplicate ? 200 : 201, r);
      }

      if (req.method === "POST" && p === "/v1/worker/register") {
        const w = await worker(req);
        const b = await json(req);
        const caps = await cp.registerWorker(w, Array.isArray(b.capabilities) ? b.capabilities.map(String) : [], b.resources ?? {});
        return send(res, 200, { workerId: w.id, capabilities: caps, leaseMs: cp.leaseMs });
      }
      if (req.method === "POST" && p === "/v1/worker/lease") {
        const w = await worker(req);
        const fresh = (await cp.store.get<WorkerRec>(C.workers, w.id))!;
        const b = await json(req).catch(() => ({}));
        const grant = await cp.lease(fresh, b?.lane === "internal" ? "internal" : "any");
        return grant ? send(res, 200, grant) : send(res, 204, {});
      }
      let mm = m(/^\/v1\/attempts\/([^/]+)\/(start|heartbeat|logs|complete)$/);
      if (req.method === "POST" && mm) {
        const w = await worker(req);
        const id = decodeURIComponent(mm[1]);
        const b = await json(req);
        switch (mm[2]) {
          case "start": return send(res, 200, await cp.start(w.id, id, String(b.leaseId)));
          case "heartbeat": return send(res, 200, await cp.heartbeat(w.id, id, String(b.leaseId)));
          case "logs": await cp.appendLog(w.id, id, Number(b.seq), String(b.data)); return send(res, 200, { ok: true });
          case "complete": return send(res, 200, await cp.complete(w.id, id, String(b.leaseId), b.result));
        }
      }
      mm = m(/^\/v1\/attempts\/([^/]+)\/inputs\/([^/]+)$/);
      if (req.method === "GET" && mm) {
        const w = await worker(req);
        const inp = await cp.inputFor(w.id, decodeURIComponent(mm[1]), String(req.headers["x-lease-id"] ?? ""), decodeURIComponent(mm[2]));
        if (!cas.has(inp.digest)) throw new HttpError(404, "input bytes missing from the artifact store");
        res.writeHead(200, { "content-type": "application/octet-stream", "content-length": inp.size, "x-sha256": inp.digest });
        return void cas.open(inp.digest).pipe(res);
      }
      if (req.method === "GET" && p === "/v1/whoami") {
        const agent = agentCredential(req);
        if (agent) {
          if (!o.authboundry) throw new HttpError(401, "AuthBoundry agent credentials are not accepted by this deployment");
          const id = await o.authboundry.identify(agent);
          if (!id) throw new HttpError(401, "invalid agent credential");
          // Scopes are the credential's ceiling; each request is still decided by AuthBoundry.
          return send(res, 200, { who: id.who, scopes: id.scopes, authority: "authboundry", expiresAt: id.expiresAt });
        }
        const c = caller(req);
        return send(res, 200, { who: c.who, scopes: c.scopes, authority: "operator-token" });
      }
      if (req.method === "GET" && p === "/v1/runs") {
        const pr = await authorize(req, CAP.runRead);
        const where: { field: string; eq: string }[] = [];
        for (const f of ["repository", "sha", "state"]) {
          const v = url.searchParams.get(f);
          if (v !== null) {
            if (!/^[A-Za-z0-9._\/-]{1,200}$/.test(v)) throw new HttpError(400, `invalid ${f}`);
            where.push({ field: f, eq: v });
          }
        }
        // Like every other read: a token without admin sees only the runs it submitted.
        if (!pr.seesAllRuns) where.push({ field: "actor", eq: pr.who });
        const limit = Number(url.searchParams.get("limit") ?? 20);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, "limit must be 1..200");
        const runs = await cp.store.query<RunRec>(C.runs, where, { limit, orderBy: [{ field: "createdAt", direction: "desc" }] });
        return send(res, 200, runs.map((r) => ({
          id: r.id, repository: r.repository, ref: r.ref, sha: r.sha, kind: r.kind, trusted: r.trusted, state: r.state,
          createdAt: r.createdAt, finishedAt: r.finishedAt, reason: r.reason,
        })));
      }
      mm = m(/^\/v1\/runs\/([^/]+)\/evidence$/);
      if (req.method === "GET" && mm) { await ownRun(req, mm[1], CAP.runRead); return send(res, 200, await cp.evidence(mm[1])); }
      mm = m(/^\/v1\/artifacts\/sha256\/([0-9a-f]{64})$/);
      if (req.method === "PUT" && mm) {
        const w = await worker(req);
        const hex = mm[1];
        const declared = req.headers["content-length"] ? Number(req.headers["content-length"]) : undefined;
        const { size, created } = await cas.put(req, hex, declared);
        const id = artifactIdOf(hex);
        // Content-addressed: identical bytes from a later build are the same artifact. The metadata record
        // is created once; the transaction id is unique per upload so a repeat is a precondition miss,
        // never an idempotency conflict.
        if (!(await cp.store.get(C.artifacts, id))) {
          try {
            await cp.store.transact(`artifact:${id}:${randomUUID()}`, [{ collection: C.artifacts, id, requireAbsent: true, value: { size, storedAt: cp.now(), firstUploader: w.id } }]);
          } catch (e) { if (!(e instanceof PreconditionFailed)) throw e; }
        }
        return send(res, created ? 201 : 200, { digest: hex, size });
      }
      mm = m(/^\/v1\/artifacts\/sha256\/([0-9a-f]{64})$/);
      if (req.method === "GET" && mm) {
        const pr = await authorize(req, CAP.artifactRead);
        if (!pr.admin) {
          // Without admin: only an artifact produced by the run named in ?run= (for operator tokens, a run they submitted).
          const runId = url.searchParams.get("run") ?? "";
          await ownRun(req, runId, CAP.artifactRead, pr);
          const attempts = await cp.store.query<AttemptRec>(C.attempts, [{ field: "runId", eq: runId }], { limit: 1000 });
          if (!attempts.some((a) => a.artifacts.some((x) => x.digest === mm![1]))) throw new HttpError(404, "not found");
        }
        if (!cas.has(mm[1])) throw new HttpError(404, "not found");
        res.writeHead(200, { "content-type": "application/octet-stream" });
        return void cas.open(mm[1]).pipe(res);
      }

      mm = m(/^\/v1\/runs\/([^/]+)$/);
      if (req.method === "GET" && mm) return send(res, 200, await ownRun(req, mm[1], CAP.runRead));
      mm = m(/^\/v1\/runs\/([^/]+)\/jobs$/);
      if (req.method === "GET" && mm) {
        await ownRun(req, mm[1], CAP.runRead);
        const jobs = await cp.store.query(C.jobs, [{ field: "runId", eq: mm[1] }], { limit: 1000 });
        return send(res, 200, jobs.map(({ spec, ...j }: any) => ({ ...j, requires: spec.requires, needs: spec.needs })));
      }
      mm = m(/^\/v1\/runs\/([^/]+)\/statuses$/);
      if (req.method === "GET" && mm) {
        await ownRun(req, mm[1], CAP.runRead);
        const rows = await cp.store.query(C.outbox, [{ field: "runId", eq: mm[1] }], { limit: 1000, orderBy: [{ field: "createdAt", direction: "asc" }] });
        return send(res, 200, rows.map((r: any) => ({ context: r.context, state: r.state, delivered: r.delivered, attempts: r.attempts, lastError: r.lastError ?? null })));
      }
      mm = m(/^\/v1\/attempts\/([^/]+)\/log$/);
      if (req.method === "GET" && mm) {
        const pr = await authorize(req, CAP.runRead);
        if (!pr.admin) {
          const at = await cp.store.get<AttemptRec>(C.attempts, decodeURIComponent(mm[1]));
          if (!at) throw new HttpError(404, "not found");
          await ownRun(req, at.runId, CAP.runRead, pr);
        }
        const text = await cp.readLog(decodeURIComponent(mm[1]));
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        return res.end(text);
      }
      mm = m(/^\/v1\/runs\/([^/]+)\/cancel$/);
      if (req.method === "POST" && mm) {
        const pr = await authorize(req, CAP.runCancel);
        await cp.cancelRun(mm[1], pr.who, pr.decisionId);
        return send(res, 200, { ok: true });
      }
      mm = m(/^\/v1\/jobs\/([^/]+)\/approve$/);
      if (req.method === "POST" && mm) {
        const pr = await authorize(req, CAP.jobApprove);
        await cp.approve(decodeURIComponent(mm[1]), pr.who, pr.decisionId);
        return send(res, 200, { ok: true });
      }
      // Execution request from an authority that owns the decision (Boundry Maintenance): run this recipe on
      // this exact commit. Idempotent per requestId; the requester receives run ids and reads evidence later.
      if (req.method === "POST" && p === "/v1/executions") {
        const pr = await authorize(req, CAP.executionSubmit);
        const who = pr.who;
        const b = await json(req);
        if (!/^[A-Za-z0-9][A-Za-z0-9@._\/-]{0,200}$/.test(String(b.requestId ?? ""))) throw new HttpError(400, "requestId required");
        if (!/^[0-9a-f]{40}$/.test(String(b.commit ?? ""))) throw new HttpError(400, "commit must be a full sha");
        if (!b.recipe?.source || !/^\.boundry\/recipes\/[A-Za-z0-9._-]+\.md$/.test(String(b.recipe.path ?? ""))) throw new HttpError(400, "recipe {path, source} required");
        const r = await cp.intake({ provider: "execution", deliveryId: String(b.requestId), kind: "manual", repository: String(b.repository), ref: `refs/heads/${String(b.branch ?? "main")}`, sha: String(b.commit), trusted: true, actor: who, decisionId: pr.decisionId ?? undefined }, { recipe: { path: String(b.recipe.path), source: String(b.recipe.source) } });
        return send(res, r.duplicate ? 200 : 201, r);
      }
      if (req.method === "POST" && p === "/v1/dispatch") {
        const pr = await authorize(req, CAP.runDispatch);
        const who = pr.who;
        const b = await json(req);
        const branch = String(b.branch ?? "main");
        const sha = b.sha ? String(b.sha) : await cp.scm.resolveBranch(String(b.repository), branch);
        if (!sha) throw new HttpError(404, "branch not found");
        const r = await cp.intake({ provider: "boundry", deliveryId: `manual:${b.requestId ? String(b.requestId) : randomUUID()}`, kind: "manual", repository: String(b.repository), ref: `refs/heads/${branch}`, sha, trusted: true, actor: who, decisionId: pr.decisionId ?? undefined });
        return send(res, r.duplicate ? 200 : 201, r);
      }
      throw new HttpError(404, "not found");
    } catch (e) {
      const err = e as Error;
      const status = e instanceof HttpError ? e.status
        : e instanceof AuthorityError ? 403
        : e instanceof NotFound ? 404
        : e instanceof Conflict ? 409
        : e instanceof DigestMismatch ? 422
        : e instanceof TooLarge ? 413
        : e instanceof StorageExhausted ? 507
        : e instanceof StoreUnavailable ? 503
        : 500;
      if (status >= 500) log("error", { path: p, error: err.message });
      if (!res.headersSent) send(res, status, { error: err.message });
      else res.destroy();
    }
  });
}

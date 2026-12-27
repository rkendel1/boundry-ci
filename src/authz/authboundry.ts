// Boundry CI as an AuthBoundry policy enforcement point (backlog AUTHZ-1).
//
// An agent presents its AuthBoundry agent credential (`aga_<id>.<secret>`). Boundry CI never decides what it may do:
// for every request it asks AuthBoundry, presenting its own check credential (`abc_…`, bound to the boundry-ci
// application) beside the agent's, and acts only on an explicit allow that carries a durable decision_id.
// Contract: authboundry/docs/AGENT-CREDENTIALS.md ("Use: decisions and credential resolution", "Credential-derived
// principal"). The principal is derived by AuthBoundry from the credential; Boundry CI never sends one.
//
// Fail closed: an unreachable authority, a timeout, a non-JSON answer, a deny, an answer for another capability or
// application, or an allow without a decision_id is never an allow. Nothing is cached: revocation, renewal and
// replay take effect on the next request, as AuthBoundry guarantees per request.

export const AGENT_CREDENTIAL = /^aga_[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9_-]{1,256}$/;

/** The capabilities Boundry CI asks about. Declared in the boundry-ci application's AuthBoundry contract. */
export const CI_CAPABILITIES = {
  runRead: "ci.run.read",
  artifactRead: "ci.artifact.read",
  executionSubmit: "ci.execution.submit",
  runCancel: "ci.run.cancel",
  jobApprove: "ci.job.approve",
  runDispatch: "ci.run.dispatch",
} as const;
export type CiCapability = (typeof CI_CAPABILITIES)[keyof typeof CI_CAPABILITIES];

export interface AuthBoundryConfig {
  url: string; // e.g. https://auth.example.com
  applicationId: string; // the boundry-ci application in AuthBoundry
  checkCredential: string; // abc_… for that application
  timeoutMs?: number;
  fetch?: typeof fetch;
}

/** The outcome Boundry CI acts on. `principal` is AuthBoundry's, prefixed so it can never collide with an operator name. */
export type Decision =
  | { allowed: true; who: string; principalId: string; decisionId: string; capability: CiCapability }
  | { allowed: false; status: 401 | 403 | 503; reason: string; decisionId: string | null };

export interface AgentIdentity { who: string; principalId: string; scopes: string[]; expiresAt: string | null }

export class AuthBoundryPep {
  readonly #c: Required<Omit<AuthBoundryConfig, "fetch">> & { fetch: typeof fetch };
  constructor(c: AuthBoundryConfig) {
    if (!/^https?:\/\//.test(c.url)) throw new Error("AuthBoundry URL must be http(s)");
    if (!/^abc_/.test(c.checkCredential)) throw new Error("AuthBoundry check credential must be an abc_ credential");
    if (!c.applicationId) throw new Error("AuthBoundry application id is required");
    this.#c = { url: c.url.replace(/\/+$/, ""), applicationId: c.applicationId, checkCredential: c.checkCredential, timeoutMs: c.timeoutMs ?? 5000, fetch: c.fetch ?? globalThis.fetch };
  }

  async #post(path: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: any } | null> {
    try {
      const r = await this.#c.fetch(this.#c.url + path, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.#c.timeoutMs),
        redirect: "error",
      });
      let json: any = null;
      try { json = await r.json(); } catch { json = null; }
      return { status: r.status, json };
    } catch {
      return null; // unreachable, timed out, or redirected
    }
  }

  /** May the agent holding `agentCredential` do `capability` now? One AuthBoundry decision per call. */
  async decide(agentCredential: string, capability: CiCapability): Promise<Decision> {
    if (!AGENT_CREDENTIAL.test(agentCredential)) return { allowed: false, status: 401, reason: "invalid_agent_credential", decisionId: null };
    const r = await this.#post("/_authboundry/authorize/check", {
      "x-authboundry-check-credential": this.#c.checkCredential,
      "x-authboundry-agent-credential": agentCredential,
    }, { application_id: this.#c.applicationId, capability, mode: "enforce" });
    if (!r || r.status >= 500 || !r.json || typeof r.json !== "object") return { allowed: false, status: 503, reason: "authority_unavailable", decisionId: null };
    const j = r.json;
    const decisionId = typeof j.decision_id === "string" && j.decision_id ? j.decision_id : null;
    if (r.status === 401) return { allowed: false, status: 401, reason: String(j.reason ?? j.error ?? "unauthenticated"), decisionId };
    if (r.status !== 200) return { allowed: false, status: 403, reason: String(j.reason ?? j.error ?? `authority answered ${r.status}`), decisionId };
    if (j.decision_source === "fail_closed") return { allowed: false, status: 503, reason: String(j.reason ?? "authority_unavailable"), decisionId };
    const allowed = j.decision === "allow" && decisionId !== null && j.capability === capability && j.application_id === this.#c.applicationId
      && typeof j.principal_id === "string" && j.principal_id.length > 0;
    if (!allowed) return { allowed: false, status: 403, reason: String(j.reason ?? (j.decision === "allow" ? "malformed_allow" : "denied")), decisionId };
    return { allowed: true, who: `authboundry:${j.principal_id}`, principalId: j.principal_id, decisionId: decisionId!, capability };
  }

  /** Who the credential belongs to and its scopes, from AuthBoundry's introspection route (metadata only). */
  async identify(agentCredential: string): Promise<AgentIdentity | null> {
    if (!AGENT_CREDENTIAL.test(agentCredential)) return null;
    const r = await this.#post("/_authboundry/agent-credentials/self", { "x-authboundry-agent-credential": agentCredential });
    if (!r || r.status !== 200 || !r.json) return null;
    const c = r.json.credential ?? r.json;
    if (typeof c.principal_id !== "string" || c.application_id !== this.#c.applicationId) return null;
    return { who: `authboundry:${c.principal_id}`, principalId: c.principal_id, scopes: Array.isArray(c.scopes) ? c.scopes.map(String) : [], expiresAt: c.expires_at ?? null };
  }
}

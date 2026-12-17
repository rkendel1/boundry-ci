#!/usr/bin/env node
// Collect GitHub Actions usage evidence for a set of repositories, from GitHub's own API.
//
//   node tools/inventory/collect-actions.mjs --since 2026-11-01 --out DIR owner/repo ...
//
// Writes DIR/<repo>.json with: every run created since --since (event, sha, branch,
// conclusion, attempt, timestamps), every job of every attempt (runner labels, steps'
// timing), GitHub's billable timing per run (GET /runs/{id}/timing — the per-OS billable
// milliseconds GitHub itself computes), and the repository's artifact list and cache usage.
// Needs only `gh` authenticated with read access to the repositories. Deterministic: no
// estimation happens here; analysis is done by analyze-actions.mjs on the saved evidence.
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const since = opt("--since", null);
const outDir = opt("--out", "actions-evidence");
const until = opt("--until", null);
if (!since || args.length === 0) { console.error("usage: collect-actions.mjs --since YYYY-MM-DD [--until YYYY-MM-DD] --out DIR owner/repo ..."); process.exit(2); }
mkdirSync(outDir, { recursive: true });

async function api(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await run("gh", ["api", "-H", "Accept: application/vnd.github+json", path], { maxBuffer: 256 << 20 });
      return JSON.parse(stdout);
    } catch (e) {
      const msg = String(e.stderr || e.message);
      if (/HTTP 404/.test(msg)) return null;
      if (/HTTP 403/.test(msg)) return { unavailable: msg.split("\n")[0] };
      if (attempt >= 4) throw new Error(`${path}: ${msg.split("\n")[0]}`);
      await new Promise(r => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
}
// Pages with per_page=100&page=N (gh --paginate can stop silently after one page here).
async function pages(path, key) {
  const all = [];
  for (let page = 1; ; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const r = await api(`${path}${sep}per_page=100&page=${page}`);
    const items = r?.[key] ?? [];
    all.push(...items);
    if (items.length < 100) return { items: all, total: r?.total_count };
  }
}
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

for (const full of args) {
  const created = until ? `${since}..${until}` : `>=${since}`;
  const { items: runs, total } = await pages(`repos/${full}/actions/runs?created=${encodeURIComponent(created)}`, "workflow_runs");
  if (total > 1000) console.error(`${full}: ${total} runs; the runs API returns at most 1000 per query — narrow the window`);
  const detailed = await pool(runs, 8, async (r) => {
    const [jobs, timing] = await Promise.all([
      pages(`repos/${full}/actions/runs/${r.id}/jobs?filter=all`, "jobs"),
      api(`repos/${full}/actions/runs/${r.id}/timing`),
    ]);
    return {
      id: r.id, workflow: r.path, name: r.name, event: r.event, branch: r.head_branch, sha: r.head_sha,
      status: r.status, conclusion: r.conclusion, attempt: r.run_attempt, created: r.created_at,
      started: r.run_started_at, updated: r.updated_at,
      pr: (r.pull_requests ?? []).map(p => p.number),
      billable: timing?.billable ?? null, runDurationMs: timing?.run_duration_ms ?? null,
      jobs: jobs.items.map(j => ({
        id: j.id, name: j.name, attempt: j.run_attempt, status: j.status, conclusion: j.conclusion,
        started: j.started_at, completed: j.completed_at, labels: j.labels, runner: j.runner_name, group: j.runner_group_name,
        steps: (j.steps ?? []).map(s => ({ name: s.name, conclusion: s.conclusion, started: s.started_at, completed: s.completed_at })),
      })),
    };
  });
  const artifacts = (await pages(`repos/${full}/actions/artifacts`, "artifacts")).items
    .map(a => ({ name: a.name, size: a.size_in_bytes, expired: a.expired, created: a.created_at, expires: a.expires_at, run: a.workflow_run?.id }));
  const cacheUsage = await api(`repos/${full}/actions/cache/usage`);
  const caches = await api(`repos/${full}/actions/caches?per_page=100`);
  const retention = await api(`repos/${full}/actions/permissions/artifact-and-log-retention`);
  const workflows = (await api(`repos/${full}/actions/workflows?per_page=100`))?.workflows?.map(w => ({ path: w.path, state: w.state })) ?? [];
  const file = `${outDir}/${full.replace("/", "__")}.json`;
  writeFileSync(file, JSON.stringify({ repo: full, since, until, collectedAt: new Date().toISOString(), runCount: runs.length, workflows, runs: detailed, artifacts, cacheUsage, caches: caches?.actions_caches ? { total: caches.total_count, bytes: caches.actions_caches.reduce((a, c) => a + c.size_in_bytes, 0), sampled: caches.actions_caches.length } : caches, retention }, null, 1));
  console.log(`${full}: ${runs.length} runs, ${detailed.reduce((a, r) => a + r.jobs.length, 0)} jobs, ${artifacts.length} artifacts -> ${file}`);
}

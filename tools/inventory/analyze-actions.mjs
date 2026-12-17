#!/usr/bin/env node
// Analyze evidence written by collect-actions.mjs.
//
//   node tools/inventory/analyze-actions.mjs DIR [--from YYYY-MM-DD --to YYYY-MM-DD] [--json out.json]
//
// Billing model applied (GitHub's published rules, Jan 2026 price list):
//   - each job is billed separately, rounded UP to the whole minute;
//   - GitHub-hosted Linux 2-core $0.006/min, Windows $0.010/min, macOS $0.062/min;
//   - self-hosted runners: $0 today (a $0.002/min platform fee was announced for 2026-03-01
//     and postponed; treat as a risk, not a cost);
//   - public repositories: standard runners free (only private repositories are collected).
// Included plan minutes are NOT subtracted: the result is gross metered usage. The
// difference between this and the invoice is the plan allowance (+ storage), which only
// the account's billing page shows.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v; };
const from = opt("--from", null), to = opt("--to", null), jsonOut = opt("--json", null);
const dir = args[0];
const PRICE = { linux: 0.006, windows: 0.010, macos: 0.062, selfhosted: 0 };
const osOf = (labels = []) => {
  const l = labels.join(" ").toLowerCase();
  if (/self-hosted/.test(l)) return "selfhosted";
  if (/macos/.test(l)) return "macos";
  if (/windows/.test(l)) return "windows";
  return "linux";
};
const inWindow = (t) => (!from || t >= from) && (!to || t < to);
const min = (a, b) => (a && b ? Math.max(0, Date.parse(b) - Date.parse(a)) / 60000 : 0);

const report = { window: { from, to }, repos: {}, totals: null };
const T = newAcc();
function newAcc() {
  return { runs: 0, jobs: 0, wallMin: 0, billMin: { linux: 0, windows: 0, macos: 0, selfhosted: 0 }, cost: 0,
    waste: { cancelled: 0, failed: 0, rerunAttempts: 0, duplicatePushPr: 0 },
    byEvent: {}, workflows: {}, steps: { setup: 0, install: 0, other: 0 }, durations: [] };
}
const SETUP = /^(set up job|run actions\/checkout|checkout|post |complete job|run actions\/setup-|setup |install rust|run dtolnay|run swatinem|cache|run actions\/cache|restore)/i;
const INSTALL = /(npm ci|npm install|pnpm install|yarn install|bun install|cargo fetch|apt-get|install dependencies|install deps)/i;

for (const f of readdirSync(dir).filter(f => f.endsWith(".json"))) {
  const ev = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
  const R = newAcc();
  const runs = ev.runs.filter(r => inWindow(r.created));
  // push + pull_request runs of the same workflow on the same commit validate the same tree.
  const bySha = new Map();
  for (const r of runs) { const k = `${r.workflow}@${r.sha}`; (bySha.get(k) ?? bySha.set(k, []).get(k)).push(r); }
  const dupRunIds = new Set();
  for (const group of bySha.values()) {
    const ev2 = new Set(group.map(r => r.event));
    if (ev2.has("push") && ev2.has("pull_request")) for (const r of group) if (r.event === "pull_request") dupRunIds.add(r.id);
  }
  for (const r of runs) {
    R.runs++;
    const wf = (R.workflows[r.workflow] ??= { runs: 0, jobs: 0, billMin: 0, cost: 0, wallMin: 0, events: {}, cancelledMin: 0, failedMin: 0, dupMin: 0, maxRunMin: 0 });
    wf.runs++; wf.events[r.event] = (wf.events[r.event] ?? 0) + 1;
    let runBill = 0, runWall = 0;
    for (const j of r.jobs) {
      const wall = min(j.started, j.completed);
      if (!j.started || !j.completed || wall === 0 && j.conclusion === "skipped") continue;
      const os = osOf(j.labels);
      const bill = Math.ceil(wall);
      const cost = bill * PRICE[os];
      R.jobs++; R.wallMin += wall; R.billMin[os] += bill; R.cost += cost;
      wf.jobs++; wf.billMin += bill; wf.cost += cost; wf.wallMin += wall;
      runBill += cost; runWall = Math.max(runWall, min(r.started ?? r.created, j.completed));
      if (j.conclusion === "cancelled") { R.waste.cancelled += cost; wf.cancelledMin += bill; }
      else if (j.conclusion === "failure") { R.waste.failed += cost; wf.failedMin += bill; }
      if (j.attempt > 1) R.waste.rerunAttempts += cost;
      if (dupRunIds.has(r.id)) { R.waste.duplicatePushPr += cost; wf.dupMin += bill; }
      for (const s of j.steps) {
        const m = min(s.started, s.completed);
        if (SETUP.test(s.name)) R.steps.setup += m; else if (INSTALL.test(s.name)) R.steps.install += m; else R.steps.other += m;
      }
    }
    R.byEvent[r.event] = (R.byEvent[r.event] ?? 0) + runBill;
    wf.maxRunMin = Math.max(wf.maxRunMin, runWall);
    if (runWall > 0) R.durations.push(runWall);
  }
  report.repos[ev.repo] = R;
  const live = ev.artifacts.filter(a => !a.expired);
  R.storage = { liveArtifacts: live.length, liveArtifactBytes: live.reduce((a, x) => a + x.size, 0), retention: ev.retention, caches: ev.caches };
  for (const k of ["runs", "jobs", "wallMin", "cost"]) T[k] += R[k];
  for (const k in R.billMin) T.billMin[k] += R.billMin[k];
  for (const k in R.waste) T.waste[k] += R.waste[k];
  for (const k in R.steps) T.steps[k] += R.steps[k];
  for (const k in R.byEvent) T.byEvent[k] = (T.byEvent[k] ?? 0) + R.byEvent[k];
  T.durations.push(...R.durations);
}
const p = (xs, q) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const fmt = (n) => (Math.round(n * 100) / 100);
const finish = (A) => { A.p50RunMin = fmt(p(A.durations, 0.5)); A.p90RunMin = fmt(p(A.durations, 0.9)); delete A.durations;
  A.cost = fmt(A.cost); A.wallMin = Math.round(A.wallMin); for (const k in A.waste) A.waste[k] = fmt(A.waste[k]);
  for (const k in A.byEvent) A.byEvent[k] = fmt(A.byEvent[k]); for (const k in A.steps) A.steps[k] = Math.round(A.steps[k]);
  for (const w of Object.values(A.workflows)) { w.cost = fmt(w.cost); w.wallMin = Math.round(w.wallMin); w.maxRunMin = fmt(w.maxRunMin); } };
for (const R of Object.values(report.repos)) finish(R);
finish(T); report.totals = T;
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 1));

console.log(`window ${from ?? "-"} .. ${to ?? "-"}`);
console.log(`TOTAL runs=${T.runs} jobs=${T.jobs} billMin=${JSON.stringify(T.billMin)} gross=$${T.cost} p50=${T.p50RunMin}m p90=${T.p90RunMin}m`);
console.log(`  waste $: ${JSON.stringify(T.waste)}  byEvent $: ${JSON.stringify(T.byEvent)}  stepMin: ${JSON.stringify(T.steps)}`);
for (const [name, R] of Object.entries(report.repos).sort((a, b) => b[1].cost - a[1].cost)) {
  if (!R.runs) continue;
  console.log(`\n${name}: runs=${R.runs} jobs=${R.jobs} billMin=${JSON.stringify(R.billMin)} $${R.cost} waste=${JSON.stringify(R.waste)} artifacts=${R.storage.liveArtifacts}/${(R.storage.liveArtifactBytes / 1e6).toFixed(0)}MB`);
  for (const [wf, w] of Object.entries(R.workflows).sort((a, b) => b[1].cost - a[1].cost).slice(0, 8))
    console.log(`   $${w.cost.toFixed(2).padStart(7)} ${String(w.billMin).padStart(6)}m runs=${w.runs} jobs=${w.jobs} maxRun=${w.maxRunMin}m cancelled=${w.cancelledMin}m failed=${w.failedMin}m dupPR=${w.dupMin}m ${wf} ${JSON.stringify(w.events)}`);
}

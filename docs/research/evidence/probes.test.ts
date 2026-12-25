// Defect probes: unmodified control plane + a real feltdb-server. Each asserts the DEFECT, so "ok" means reproduced;
// when a defect is fixed, invert its assertion and move it to test/. Run: FELTDB_SERVER_BIN=... node --test docs/research/evidence/probes.test.ts
// P2 and P10 are withheld (security-relevant; reported to the owner directly).
import { test, beforeEach, afterEach } from "node:test"; import assert from "node:assert/strict";
import { FeltDbProcess, FakeScm, makeCp, sha } from "../../../test/helpers.ts";
import { ControlPlane, C } from "../../../src/control/core.ts";
import { compile } from "../../../src/spec/compile.ts";
let db: FeltDbProcess; beforeEach(async()=>{db=new FeltDbProcess(); await db.start();}); afterEach(async()=>{await db.stop();});
let n=0; const ev=(repo:string,s:string,o:any={})=>({provider:"github",deliveryId:`d${++n}`,kind:"push" as const,repository:repo,ref:"refs/heads/main",sha:s,trusted:true,...o});
async function worker(cp:ControlPlane,caps=["linux-small"]){const id=`w-${++n}`;const w=await cp.authenticateWorker(await cp.createWorker(id,caps));await cp.registerWorker(w,caps,{});return (await cp.store.get<any>(C.workers,id))!;}
const jobsOf=async(cp:ControlPlane,r:string)=>Object.fromEntries((await cp.store.query<any>(C.jobs,[{field:"runId",eq:r}],{limit:1000})).map((j:any)=>[j.key,j]));

test("P1 superseded queued job never gets a final commit status", async()=>{ const {cp,scm,clock}=makeCp(db); const y=`version: 1\non: {push: {}}\nconcurrency: {group: "\${repository}/\${ref}", cancel_in_progress: true}\ndefaults: {image: a}\njobs: {t: {steps: [{run: "true"}]}}`;
  scm.files.set(`a/r@${sha(1)}`,y); scm.files.set(`a/r@${sha(2)}`,y);
  await cp.intake(ev("a/r",sha(1))); await cp.deliverStatuses(); clock.advance(1000); await cp.intake(ev("a/r",sha(2))); await cp.deliverStatuses();
  const st=scm.statuses.filter(s=>s.sha===sha(1)); console.log(st.map(s=>`${s.context}=${s.state}`)); 
  assert.equal(st.filter(s=>s.context==="boundry-ci/t").at(-1)!.state,"pending"); assert.equal(st.filter(s=>s.context==="boundry-ci").at(-1)!.state,"error"); });

test("P3 worker-reported infrastructure failure is not retried though retry.on includes infrastructure", async()=>{ const {cp,scm}=makeCp(db);
  scm.files.set(`a/r@${sha(1)}`,`version: 1\non: {push: {}}\ndefaults: {image: a, retry: {max_attempts: 3, on: [infrastructure]}}\njobs: {t: {steps: [{run: "true"}]}}`);
  const r=await cp.intake(ev("a/r",sha(1))); const w=await worker(cp); const g=(await cp.lease(w))!; await cp.start(w.id,g.attemptId,g.leaseId);
  await cp.complete(w.id,g.attemptId,g.leaseId,{outcome:"failed",exitCode:null,reason:"infrastructure: cache volume init failed (125)",logChunks:0,artifacts:[]});
  const j=(await jobsOf(cp,r.runId!)).t; console.log(j.state,j.attempts,j.reason); assert.equal(j.state,"failed"); assert.equal(j.attempts,1); });

test("P4 on.push.paths accepted by the schema and silently ignored", ()=>{ const ctx:any={repository:"a/r",kind:"push",ref:"refs/heads/main",sha:sha(1),trusted:true};
  const r=compile(`version: 1\non: {push: {paths: ["docs/**"]}}\njobs: {t: {image: a, steps: [{run: "true"}]}}`,ctx); console.log("jobs planned regardless of changed files:",r.plan.jobs.length); assert.equal(r.plan.jobs.length,1); });
test("P5 on.upstream.repositories accepted and ignored", ()=>{ const r=compile(`version: 1\non: {upstream: {repositories: ["only/this"]}}\njobs: {t: {image: a, steps: [{run: "true"}]}}`,{repository:"a/r",kind:"upstream",ref:"refs/heads/main",sha:sha(1),trusted:true} as any); assert.equal(r.plan.jobs.length,1); });

test("P6 lease head-of-line: 200 queued jobs no worker can serve starve an eligible job", async()=>{ const {cp,scm,clock}=makeCp(db);
  const m=Array.from({length:16},(_,i)=>i).join(","); scm.files.set(`a/mac@${sha(1)}`,`version: 1\non: {push: {}}\ndefaults: {image: a, requires: [macos-arm64], steps: [{run: "true"}]}\njobs: {${[0,1,2,3].map(i=>`j${i}: {matrix: {a: [${m}], b: [1,2,3,4]}}`).join(", ")}}`);
  scm.files.set(`a/lin@${sha(2)}`,`version: 1\non: {push: {}}\njobs: {t: {image: a, steps: [{run: "true"}]}}`);
  await cp.intake(ev("a/mac",sha(1))); clock.advance(1000); await cp.intake(ev("a/lin",sha(2))); const w=await worker(cp); const g=await cp.lease(w); console.log("grant for an eligible linux job behind 256 macOS jobs:",g); assert.equal(g,null); });

test("P7 status outbox starvation: 100 permanently failing statuses block newer ones", async()=>{ const {cp,scm,clock}=makeCp(db); const y=(k:number)=>`version: 1\non: {push: {}}\ndefaults: {image: a, steps: [{run: "true"}]}\njobs: {j: {matrix: {a: [${Array.from({length:16},(_,i)=>i)}], b: [${Array.from({length:4},(_,i)=>i)}]}}}`;
  scm.files.set(`gone/r@${sha(1)}`,y(1)); scm.files.set(`gone/r@${sha(3)}`,y(1)); scm.files.set(`ok/r@${sha(2)}`,`version: 1\non: {push: {}}\njobs: {t: {image: a, steps: [{run: "true"}]}}`);
  const real=scm.reportStatus.bind(scm); scm.reportStatus=async(r:string,s:string,x:any)=>{ if(r==="gone/r") throw new Error("HTTP 404"); return real(r,s,x); };
  await cp.intake(ev("gone/r",sha(1))); await cp.intake(ev("gone/r",sha(3))); clock.advance(1000); await cp.intake(ev("ok/r",sha(2))); for(let i=0;i<5;i++) await cp.deliverStatuses();
  console.log("ok/r statuses delivered after 5 rounds:",scm.statuses.filter(s=>s.repository==="ok/r").length); assert.equal(scm.statuses.filter(s=>s.repository==="ok/r").length,0); });

test("P8 schedule removed from the pipeline keeps firing", async()=>{ const {cp,scm,clock}=makeCp(db); const y=(s:string)=>`version: 1\non: {push: {}${s}}\njobs: {t: {image: a, steps: [{run: "true"}]}}`;
  scm.files.set(`a/r@${sha(1)}`,y(`, schedule: [{cron: "0 3 * * *", branch: main}]`)); scm.files.set(`a/r@${sha(2)}`,y("")); await cp.intake(ev("a/r",sha(1))); await cp.intake(ev("a/r",sha(2)));
  const s=await cp.store.query<any>(C.schedules,[],{}); console.log("schedules after removal:",s.length,"enabled",s[0]?.enabled); scm.branches.set("a/r#main",sha(2)); clock.advance(24*3600e3); const f=await cp.tickSchedules(); const e=(await cp.store.query<any>(C.events,[{field:"kind",eq:"schedule"}],{})); console.log("fired",f,e.map((x:any)=>x.outcome)); assert.equal(f,1); });

test("P9 no retention: artifact GC has no caller; refs past retention stay", async()=>{ const {readFileSync,readdirSync}=await import("node:fs"); const walk=(d:string):string[]=>readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walk(`${d}/${e.name}`):[`${d}/${e.name}`]); const src=[new URL("../../../src",import.meta.url).pathname,new URL("../../../bin",import.meta.url).pathname].flatMap(walk).filter(f=>f.endsWith(".ts")); const callers=src.filter(f=>/\.sweep\(/.test(readFileSync(f,"utf8"))); const prune=src.filter(f=>/volume",\s*"(rm|prune)|volume prune/.test(readFileSync(f,"utf8"))); console.log("sweep callers",callers,"cache volume pruning",prune); assert.equal(callers.length,0); assert.equal(prune.length,0); });


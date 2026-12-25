import { readFileSync } from "node:fs";
const d=JSON.parse(readFileSync(process.argv[2],"utf8")); const T=s=>Date.parse(s);
const runs=[];const jobs=[];
for(const [repo,r] of Object.entries(d)) for(const c of r.recs){
  const by={}; for(const s of c.statuses)(by[s.context]??=[]).push(s);
  for(const [ctx,l] of Object.entries(by)){ l.sort((a,b)=>T(a.at)-T(b.at));
    let pend=null; for(const s of l){ if(s.state==="pending"){pend=s;continue;} const o={repo:repo.split("/")[1],sha:c.sha.slice(0,7),on:c.on,ctx,q:pend?T(pend.at):null,f:T(s.at),state:s.state,desc:s.desc}; (ctx.includes("/")?jobs:runs).push(o); pend=null; }
    if(pend) (ctx.includes("/")?jobs:runs).push({repo:repo.split("/")[1],sha:c.sha.slice(0,7),on:c.on,ctx,q:T(pend.at),f:null,state:"PENDING",desc:pend.desc}); } }
const q=(xs,p)=>{const s=[...xs].sort((a,b)=>a-b);return s.length?+s[Math.min(s.length-1,Math.floor(p*s.length))].toFixed(1):null};
const cnt=xs=>xs.reduce((a,x)=>(a[x]=(a[x]??0)+1,a),{});
const all=[...runs,...jobs].map(x=>x.f??x.q); console.log("window",new Date(Math.min(...all)).toISOString(),new Date(Math.max(...all)).toISOString());
console.log("runs",runs.length,cnt(runs.map(r=>r.state)),"jobs",jobs.length,cnt(jobs.map(r=>r.state)));
for(const repo of new Set(jobs.map(j=>j.repo))){ const js=jobs.filter(j=>j.repo===repo),rs=runs.filter(j=>j.repo===repo);
  console.log("\n"+repo,"runs",cnt(rs.map(r=>r.state)),"jobs",cnt(js.map(r=>r.state)));
  for(const ctx of new Set(js.map(j=>j.ctx))){ const x=js.filter(j=>j.ctx===ctx); const lat=x.filter(j=>j.q&&j.f&&j.state!=="error").map(j=>(j.f-j.q)/60000); console.log("  ",ctx.padEnd(34),JSON.stringify(cnt(x.map(j=>j.state))),"queued→final min p50",q(lat,.5),"p90",q(lat,.9),"max",q(lat,1),"n",lat.length); }
  console.log("   non-success reasons",cnt(js.filter(j=>j.state!=="success").map(j=>j.ctx.split("/")[1]+": "+j.desc))); }
// reconstruct a single-worker timeline: job completions ordered; busy gaps
const fin=jobs.filter(j=>j.f&&(j.state==="success"||j.state==="failure")).sort((a,b)=>a.f-b.f);
console.log("\nTimeline (finals)"); let prev=null; for(const j of fin){ const start=Math.max(j.q??0,prev??0); j.exec=(j.f-start)/60000; j.wait=j.q?(start-j.q)/60000:null; prev=j.f; }
const ex=fin.filter(j=>j.q); console.log("inferred (1 worker) wait min p50",q(ex.map(j=>j.wait),.5),"p90",q(ex.map(j=>j.wait),.9),"max",q(ex.map(j=>j.wait),1),"; exec p50",q(ex.map(j=>j.exec),.5),"p90",q(ex.map(j=>j.exec),.9));
const day={}; for(const j of ex){const k=new Date(j.f).toISOString().slice(0,10);(day[k]??=[]).push(j);} for(const [k,v] of Object.entries(day)) console.log(k,"jobs",v.length,"busy min",v.reduce((a,j)=>a+j.exec,0).toFixed(0),"wait p50",q(v.map(j=>j.wait),.5),"p90",q(v.map(j=>j.wait),.9),"max",q(v.map(j=>j.wait),1),cnt(v.map(j=>j.state)));
if(process.argv[3]==="-v") for(const j of fin) console.log(new Date(j.f).toISOString().slice(5,19),j.repo.padEnd(12),j.sha,j.on.padEnd(6),j.ctx.padEnd(30),j.state.padEnd(8),"wait",j.wait?.toFixed(1),"exec",j.exec.toFixed(1),j.desc);
console.log("\nstill pending:"); for(const j of [...runs,...jobs].filter(j=>j.state==="PENDING").sort((a,b)=>a.q-b.q)) console.log(new Date(j.q).toISOString(),j.repo,j.sha,j.on,j.ctx,j.desc);

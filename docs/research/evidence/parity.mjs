// Same commit, same translated job: GitHub-hosted vs Boundry-CI verdict and execution time.
import {readFileSync} from "node:fs"; const S=process.argv[2]; const st=JSON.parse(readFileSync(S+"/statuses.json"));
const MAP={feltkit:{test:/ci\.yml$/,e2e:/ci\.yml$/},appboundry:{build:/\/ci\.yml$/,portal:/cloud-portal/},authboundry:{verify:/architecture-inv/,portal:/portal\.yml/},"org-agent":{consistency:/control-plane/,tests:/control-plane/}};
const NAME={feltkit:{test:/^(test|build, typecheck)/i,e2e:/^(e2e|first-run)(?!-)/i},"org-agent":{consistency:/consist/i,tests:/^(?!.*consist)/i}}; const T=Date.parse; const all=[];
for(const [repo,m] of Object.entries(MAP)){ const d=JSON.parse(readFileSync(`${S}/merged/rkendel1__${repo}.json`)); 
 if(process.argv[3]==="names"){ const n=new Set(); for(const r of d.runs) if(r.created>"2026-12-20") for(const j of r.jobs) n.add(r.workflow.split("/").pop()+" :: "+j.name); console.log(repo,[...n]); continue; }
 for(const c of st["rkendel1/"+repo].recs){ const by={}; for(const s of c.statuses)(by[s.context]??=[]).push(s);
  for(const job of Object.keys(m)){ const l=(by["boundry-ci/"+job]??[]).filter(s=>s.state==="success"||s.state==="failure"); if(!l.length) continue; const fin=l.sort((a,b)=>T(b.at)-T(a.at))[0];
   const gh=d.runs.filter(r=>r.sha===c.sha&&m[job].test(r.workflow)).flatMap(r=>r.jobs.filter(j=>["success","failure","cancelled"].includes(j.conclusion)&&(NAME[repo]?.[job]??/./).test(j.name)).map(j=>({c:j.conclusion,m:(T(j.completed)-T(j.started))/60000})));
   for(const g of gh) all.push({repo,job,sha:c.sha.slice(0,7),b:fin.state,bd:fin.description??fin.desc,g:g.c,gm:g.m}); } } }

const cnt={}; for(const x of all){ const k=`${x.repo}/${x.job}`; const o=(cnt[k]??={n:0,agree:0,gm:[],dis:[]}); o.n++; const gg=x.g==="cancelled"?"failure":x.g; if(gg===x.b) o.agree++; else o.dis.push(`${x.sha} B:${x.b}(${x.bd}) G:${x.g}`); o.gm.push(x.gm); }
const med=a=>a.sort((x,y)=>x-y)[a.length>>1]; for(const [k,o] of Object.entries(cnt)) console.log(k,"n",o.n,"agree",o.agree,"GitHub median min",med(o.gm).toFixed(1),"disagree",o.dis);

import fs from 'node:fs'; const S=process.argv[2]; const T=s=>Date.parse(s); const F=T('2026-11-25T00:00:00Z'), CUT=T('2026-12-22T19:40:00Z');
const q=(xs,p)=>{const s=[...xs].sort((a,b)=>a-b);return s.length?+s[Math.min(s.length-1,Math.floor(p*s.length))].toFixed(2):null};
const J=[]; let runs=0; const runConc={};
for(const f of fs.readdirSync(S+'/merged')){const d=JSON.parse(fs.readFileSync(S+'/merged/'+f)); for(const r of d.runs){ if(T(r.created)<F)continue; runs++; runConc[r.conclusion]=(runConc[r.conclusion]||0)+1;
  for(const j of r.jobs||[]){ if(!j.started||!j.completed||j.conclusion==='skipped')continue; const min=(T(j.completed)-T(j.started))/60000; if(min<0)continue; const mac=/macos/i.test((j.labels||[]).join()); const win=/windows/i.test((j.labels||[]).join()); const bill=Math.max(1,Math.ceil(min)); const cost=bill*(mac?.062:win?.010:.006);
   J.push({repo:d.repo.split('/')[1],wf:r.workflow.split('/').pop(),name:j.name,sha:r.sha,event:r.event,c:j.conclusion,min,bill,cost,mac,queue:j.attempt===1?(T(j.started)-T(r.created))/60000:null,hasNeeds:null,start:T(j.started),end:T(j.completed),created:T(r.created),attempt:r.attempt,run:r.id}); }}}
const pub=new Set(['boundry-ci']); const P=J; const sum=(a,f)=>a.reduce((x,y)=>x+f(y),0); const $=x=>'$'+x.toFixed(2);
console.log('runs',runs,runConc,'executed jobs',P.length,'cost',$(sum(P,x=>x.cost)));
const by=c=>P.filter(x=>x.c===c); for(const c of ['success','failure','cancelled','timed_out'])console.log(c,by(c).length,$(sum(by(c),x=>x.cost)),'bill min',sum(by(c),x=>x.bill));
console.log('cost per successful job (all spend / successes)',$(sum(P,x=>x.cost)/by('success').length),' cost of a successful job alone',$(sum(by('success'),x=>x.cost)/by('success').length));
// first job per run queue latency
const first={}; for(const j of P){ if(j.queue==null)continue; if(!(j.run in first)||j.queue<first[j.run])first[j.run]=j.queue;} const ql=Object.values(first).filter(x=>x>=0&&x<600); console.log('GitHub first-job start latency min p50',q(ql,.5),'p90',q(ql,.9),'p99',q(ql,.99),'max',q(ql,1),'n',ql.length);
for(const [n,sel] of [['before cutover',j=>j.created<CUT],['since cutover',j=>j.created>=CUT]]){const x=P.filter(sel); const days=(Math.max(...x.map(j=>j.end))-Math.min(...x.map(j=>j.start)))/864e5; console.log(n,'jobs',x.length,$(sum(x,j=>j.cost)),'days',days.toFixed(1),'per day',$(sum(x,j=>j.cost)/days),'without portal hang',$(sum(x.filter(j=>j.wf!=='cloud-portal.yml'),j=>j.cost)/days),'success%',(100*x.filter(j=>j.c==='success').length/x.length).toFixed(0))}
// duplicates: same repo, workflow, job name, sha executed >1 time (push+PR) all successful
const g={}; for(const j of P)(g[[j.repo,j.wf,j.name,j.sha]]??=[]).push(j); let dn=0,dc=0,ds=0,dsc=0; for(const l of Object.values(g)){ if(l.length>1){l.sort((a,b)=>a.start-b.start); const firstOk=l.findIndex(x=>x.c==='success'); l.slice(1).forEach(x=>{dn++;dc+=x.cost}); if(firstOk>=0) l.slice(firstOk+1).forEach(x=>{ds++;dsc+=x.cost}); }} console.log('repeat executions of same job+sha',dn,$(dc),'; after an earlier success',ds,$(dsc));
// short job rounding
console.log('round-up overhead',$(sum(P,x=>x.cost-x.min*(x.mac?.062:.006))),'jobs under 1 min',P.filter(x=>x.min<1).length);
// flake proxy: same job+sha with both failure and success
let fl=0,fc=0,fcost=0; for(const l of Object.values(g)){const f=l.filter(x=>x.c==='failure'); if(f.length&&l.some(x=>x.c==='success')){fl++;fc+=f.length;fcost+=sum(f,x=>x.cost)}} console.log('job+sha with both red and green',fl,'red executions',fc,$(fcost));
// recovery: time from first failure on main job to next success on main
const rec=[]; const m={}; for(const j of P.filter(x=>x.event==='push').sort((a,b)=>a.end-b.end)){const k=[j.repo,j.wf,j.name].join('|'); if(j.c==='failure'||j.c==='timed_out'){m[k]??=j.end} else if(j.c==='success'&&m[k]){rec.push((j.end-m[k])/36e5);delete m[k]}} console.log('main red→green hours p50',q(rec,.5),'p90',q(rec,.9),'n',rec.length,'still red',Object.keys(m).length,Object.keys(m));
// by class
const wfc={}; for(const j of P){const k=j.repo+'/'+j.wf; const o=wfc[k]??={cost:0,n:0,ok:0,mac:0}; o.cost+=j.cost;o.n++;o.ok+=j.c==='success';o.mac+=j.mac?j.cost:0} console.log(Object.entries(wfc).sort((a,b)=>b[1].cost-a[1].cost).slice(0,18).map(([k,o])=>`${$(o.cost).padStart(8)} ${k} jobs=${o.n} ok=${(100*o.ok/o.n).toFixed(0)}% per-ok=${$(o.cost/Math.max(1,o.ok))}${o.mac?' mac='+$(o.mac):''}`).join('\n'));
// duplicates across systems since cutover for contexts Boundry also ran

import fs from 'node:fs'; import {execFileSync} from 'node:child_process'; const S=process.argv[2]; const T=s=>Date.parse(s); const F=T('2026-11-25T00:00:00Z');
const tot={n:0,cost:0,a:0,ac:0,b:0,bc:0,d:0,dc:0,unk:0,skipok:0}; const per={};
for(const r of ['flow_db','feltkit','appboundry','authboundry','appport','org-agent']){ const G=['-C',`${S}/mirrors/${r}.git`]; const git=(...a)=>execFileSync('git',[...G,...a],{encoding:'utf8',maxBuffer:1<<28,env:{...process.env,GIT_NO_LAZY_FETCH:'1'},stdio:['ignore','pipe','ignore']});
 const C={}; for(const l of git('log','--all','--format=%H %T %ct %P').trim().split('\n')){const [h,t,ct,...p]=l.split(' ');C[h]={t,ct:+ct*1000,p}}
 const d=JSON.parse(fs.readFileSync(`${S}/merged/rkendel1__${r}.json`)); const ex=[]; for(const x of d.runs){ for(const j of x.jobs||[]){ if(!j.started||!j.completed||j.conclusion==='skipped')continue; const min=(T(j.completed)-T(j.started))/6e4; const mac=/macos/i.test((j.labels||[]).join()); ex.push({k:x.workflow+'|'+j.name,sha:x.sha,ev:x.event,c:j.conclusion,cost:Math.max(1,Math.ceil(min))*(mac?.062:.006),s:T(j.started),e:T(j.completed),created:T(x.created)}) }}
 ex.sort((a,b)=>a.s-b.s); const green={}; const cache={}; const diff=(a,b)=>cache[a+b]??=(()=>{try{return git('diff-tree','-r','--name-only',a,b).trim().split('\n').filter(Boolean)}catch{return null}})();
 // tested tree: push/dispatch → commit tree; pull_request → merge of head into main at that time. Known exactly only when head already contains main's tip.
 for(const x of ex){ const c=C[x.sha]; if(!c){tot.unk++;continue}
  const g=green[x.k]??=[]; if(x.created>=F){ tot.n++; tot.cost+=x.cost; const p=per[r]??={cost:0,same:0,docs:0}; p.cost+=x.cost;
   let hit=null; // same job, earlier success, identical content
   for(let i=g.length-1;i>=0&&!hit;i--){const y=g[i]; if(y.e>x.s)continue; if(y.tree===c.t&&(x.ev!=='pull_request'||y.sha===x.sha))hit='same';
     else if(x.ev==='push'&&c.p.length===2&&y.ev==='pull_request'&&y.sha===c.p[1]&&y.created>(C[c.p[0]]?.ct??Infinity))hit='merge'; }
   if(hit){tot[hit==='same'?'a':'b']++; tot[hit==='same'?'ac':'bc']+=x.cost; p.same+=x.cost; if(x.c==='success')tot.skipok++; else (tot.bad??=[]).push([r,x.k.split('/').pop(),x.sha.slice(0,7),x.c].join(' '))}
   else { let ok=false; for(let i=g.length-1;i>=Math.max(0,g.length-12)&&!ok;i--){const y=g[i]; if(y.e>x.s)continue; const f=diff(y.tree,c.t); if(f&&f.length&&f.every(z=>/\.md$|^docs\//.test(z)))ok=true;} if(ok){tot.d++;tot.dc+=x.cost;p.docs+=x.cost; if(x.c==='failure')(tot.docsRed??=[]).push([r,x.k.split('/').pop(),x.sha.slice(0,7)].join(' '))} } }
  if(x.c==='success')g.push({tree:c.t,sha:x.sha,ev:x.ev,e:x.e,created:x.created}); } }
console.log({...tot,bad:tot.bad?.length,badSample:tot.bad?.slice(0,30),docsRed:tot.docsRed?.length,docsRedSample:tot.docsRed?.slice(0,10)}); for(const [k,v] of Object.entries(per))console.log(k,Object.entries(v).map(([a,b])=>a+'=$'+b.toFixed(2)).join(' '));

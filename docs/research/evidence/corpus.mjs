import fs from 'node:fs'; import path from 'node:path'; import {createRequire} from 'node:module';
const require=createRequire('/home/user/boundry-ci/package.json'); const YAML=require('yaml');
const repos=['boundry-ci','flow_db','feltkit','appboundry','authboundry','appport','org-agent'];
const c={}, perWf=[], uses={}, exprs={}; const inc=(o,k)=>o[k]=(o[k]||0)+1; let wf=0,jobs=0,steps=0,runSteps=0,useSteps=0; const jobFeat={}; const wfFeat={};
for(const r of repos){const d=`/home/user/${r}/.github/workflows`; if(!fs.existsSync(d))continue;
 for(const f of fs.readdirSync(d)){ if(!/\.ya?ml$/.test(f))continue; const txt=fs.readFileSync(path.join(d,f),'utf8'); let y; try{y=YAML.parse(txt)}catch(e){console.log('parse fail',r,f);continue}
  wf++; const on=y.on??y[true]; const trig=typeof on==='string'?[on]:Array.isArray(on)?on:Object.keys(on||{}); const W=new Set(trig.map(t=>'on.'+t));
  if(on&&typeof on==='object'&&!Array.isArray(on)) for(const[t,v]of Object.entries(on)) if(v&&typeof v==='object'&&!Array.isArray(v)) for(const k of Object.keys(v)) W.add(`on.${t}.${k}`);
  for(const k of ['concurrency','permissions','env','defaults'])if(y[k])W.add('wf.'+k);
  for(const [jn,j] of Object.entries(y.jobs||{})){ jobs++; const J=new Set(); for(const k of Object.keys(j)) if(!['name','steps','runs-on'].includes(k)) J.add('job.'+k);
   const ro=JSON.stringify(j['runs-on']??'(reusable)'); J.add('runs-on '+(/matrix/.test(ro)?'matrix':/macos/.test(ro)?'macos':/windows/.test(ro)?'windows':/ubuntu.*arm/.test(ro)?'ubuntu-arm':/ubuntu/.test(ro)?'ubuntu':ro));
   if(j.strategy?.matrix){const m=j.strategy.matrix; J.add(typeof m==='string'?'matrix.dynamic':'matrix.static'); if(m.include)J.add('matrix.include'); if(m.exclude)J.add('matrix.exclude')}
   if(typeof j.if==='string'&&/vars\.BOUNDRY_CI/.test(j.if)&&j.if.length<120)J.add('job.if = BOUNDRY gate only');
   for(const s of j.steps||[]){steps++; if(s.uses){useSteps++; const u=s.uses.replace(/@.*/,''); inc(uses,u); J.add('step.uses')} if(s.run!=null){runSteps++; if(/GITHUB_OUTPUT/.test(s.run))J.add('GITHUB_OUTPUT'); if(/GITHUB_ENV/.test(s.run))J.add('GITHUB_ENV'); if(/GITHUB_PATH/.test(s.run))J.add('GITHUB_PATH'); if(/GITHUB_STEP_SUMMARY/.test(s.run))J.add('GITHUB_STEP_SUMMARY'); if(/\bdocker\b|\bpodman\b/.test(s.run))J.add('uses container engine'); if(/\bsudo\b/.test(s.run))J.add('uses sudo'); if(/\bapt(-get)?\b/.test(s.run))J.add('uses apt'); if(/\bgh\b (release|api|pr|run|workflow)/.test(s.run))J.add('uses gh')}
    for(const k of ['if','continue-on-error','id','env','working-directory','shell','timeout-minutes'])if(s[k]!=null)J.add('step.'+k)}
   const jt=JSON.stringify(j); for(const m of jt.matchAll(/\$\{\{(.*?)\}\}/g)){const e=m[1]; for(const x of e.matchAll(/\b(github|env|vars|secrets|matrix|needs|steps|inputs|runner|job|strategy)\./g))J.add('ctx.'+x[1]); for(const x of e.matchAll(/\b(hashFiles|contains|startsWith|endsWith|format|fromJSON|toJSON|join|always|failure|success|cancelled)\(/g))J.add('fn.'+x[1])}
   for(const k of ['if'])for(const src of [j.if,...(j.steps||[]).map(s=>s.if)])if(src!=null){for(const x of String(src).matchAll(/\b(always|failure|success|cancelled|contains|startsWith|endsWith|fromJSON)\(/g))J.add('fn.'+x[1])}
   for(const k of J)inc(jobFeat,k)}
  for(const k of W)inc(wfFeat,k)}}
console.log({wf,jobs,steps,runSteps,useSteps}); const top=o=>Object.entries(o).sort((a,b)=>b[1]-a[1]).map(([k,v])=>`${v}\t${k}`).join('\n');
console.log('--job features\n'+top(jobFeat)); console.log('--workflow features\n'+top(wfFeat)); console.log('--uses\n'+top(uses));

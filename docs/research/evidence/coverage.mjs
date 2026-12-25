import fs from 'node:fs'; import path from 'node:path'; import {createRequire} from 'node:module';
const YAML=createRequire('/home/user/boundry-ci/package.json')('yaml');
const repos=['flow_db','feltkit','appboundry','authboundry','appport','org-agent'];
const NATIVE=new Set(['actions/checkout']);
const TOOLCHAIN=new Set(['actions/setup-node','pnpm/action-setup','dtolnay/rust-toolchain','actions/setup-go','actions/setup-java','actions/setup-python','oven-sh/setup-bun','taiki-e/install-action']);
const CACHE=new Set(['Swatinem/rust-cache','actions/cache']); const ART=new Set(['actions/upload-artifact','actions/download-artifact']);
const rows=[];
for(const r of repos){const d=`/home/user/${r}/.github/workflows`; for(const f of fs.readdirSync(d)){if(!/\.ya?ml$/.test(f))continue; const y=YAML.parse(fs.readFileSync(path.join(d,f),'utf8'));
 for(const [jn,j] of Object.entries(y.jobs)){const b=new Set(); const ro=JSON.stringify(j['runs-on']??''); const mt=JSON.stringify(j.strategy?.matrix??'');
  const t=ro+(/matrix/.test(ro)?mt:''); if(/macos/.test(t))b.add('macOS'); if(/windows/.test(t))b.add('Windows'); if(/arm/.test(t)&&/ubuntu/.test(t))b.add('linux-arm64');
  if(j.uses)b.add('reusable workflow'); if(j.services)b.add('services'); if(j.container)b.add('container:');
  if(j.environment)b.add('environment (approval/secrets)');
  const js=JSON.stringify({...j,if:/BOUNDRY_CI/.test(j.if??'')?undefined:j.if}); if(/secrets\./.test(js))b.add('secrets'); if(j.permissions?.['id-token']||/crates-io-auth/.test(js))b.add('OIDC');
  if(j.outputs||/needs\.[\w-]+\.outputs/.test(js))b.add('job outputs'); if(/fromJSON/.test(js))b.add('dynamic matrix/fromJSON'); if(j.strategy?.matrix?.include)b.add('matrix.include');
  for(const s of j.steps||[]){ if(s.uses){const u=s.uses.replace(/@.*/,''); if(NATIVE.has(u)){} else if(TOOLCHAIN.has(u))b.add('toolchain actions'); else if(CACHE.has(u))b.add('cache actions'); else if(ART.has(u))b.add('artifact actions'); else if(u.startsWith('./'))b.add('composite (local) action'); else b.add('other action: '+u)}
   if(s.if!=null)b.add('step if/always()'); if(s['continue-on-error'])b.add('continue-on-error'); if(/\b(docker|podman)\b/.test(s.run??''))b.add('container engine'); if(/\bsudo\b|\bapt(-get)?\b/.test(s.run??''))b.add('sudo/apt'); if(/GITHUB_(ENV|OUTPUT|PATH)/.test(s.run??'')||/steps\.[\w-]+\.outputs/.test(JSON.stringify(s)))b.add('GITHUB_ENV/OUTPUT/PATH'); if(/\bgh (release|api|pr|run|workflow)/.test(s.run??''))b.add('gh/GitHub API')}
  if(/inputs\./.test(js))b.add('dispatch inputs');
  const other=/\$\{\{\s*(github|runner|vars|env)\./.test(js); if(other)b.add('github/env/vars context expressions');
  rows.push({r,f,jn,b:[...b]})}}}
const cnt={}; rows.forEach(x=>x.b.forEach(k=>cnt[k]=(cnt[k]||0)+1)); console.log('jobs',rows.length,'no blockers',rows.filter(x=>!x.b.length).length); console.log(Object.entries(cnt).sort((a,b)=>b[1]-a[1]).map(([k,v])=>v+'\t'+k).join('\n'));
const have=new Set(); const all=new Set(Object.keys(cnt)); let line=[]; const cov=()=>rows.filter(x=>x.b.every(k=>have.has(k))).length;
console.log('\nstaged coverage'); const stage=(n,ks)=>{ks.forEach(k=>have.add(k));console.log(`${cov()}/${rows.length}\t+ ${n}`)};
stage('nothing (checkout+run, static matrix, needs)',[]); stage('toolchain actions -> images',['toolchain actions']); stage('context expressions + env/output files + step if/continue-on-error',['github/env/vars context expressions','GITHUB_ENV/OUTPUT/PATH','step if/always()','continue-on-error','matrix.include']); stage('cache actions',['cache actions']); stage('artifact actions',['artifact actions']); stage('local composite actions',['composite (local) action']); stage('dispatch inputs',['dispatch inputs']); stage('job outputs + fromJSON + reusable workflow',['job outputs','dynamic matrix/fromJSON','reusable workflow']); stage('secrets',['secrets']); stage('sudo/apt in prepared image',['sudo/apt']); stage('container engine in job',['container engine']); stage('environments',['environment (approval/secrets)']); stage('OIDC + publish actions + gh API',['OIDC','gh/GitHub API',...[...all].filter(k=>k.startsWith('other action'))]); stage('linux-arm64',['linux-arm64']); stage('macOS',['macOS']); stage('Windows',['Windows']);
console.log('left',rows.filter(x=>!x.b.every(k=>have.has(k))).map(x=>x.f+'/'+x.jn+':'+x.b.filter(k=>!have.has(k))));
fs.writeFileSync('/tmp/claude-0/s/058815483906/scratchpad/coverage.json',JSON.stringify(rows,null,1));

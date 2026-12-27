import json,sys,glob,subprocess,collections
GATED={'feltkit':{'test':'test','e2e':'e2e'},'appboundry':{'build':'build','portal':'portal'},'authboundry':{'verify':'verify','portal':'portal','linux-x64':'cli-smoke'},'org-agent':{'consistency':'consistency','tests':'tests'}}
since=sys.argv[2]
def statuses(repo,sha):
    out=subprocess.run(['gh','api',f'repos/rkendel1/{repo}/commits/{sha}/statuses?per_page=100'],capture_output=True,text=True).stdout
    try: arr=json.loads(out)
    except: return {}
    latest={}
    for s in arr:  # API returns newest first
        latest.setdefault(s['context'],s['state'])
    return latest
res=collections.defaultdict(collections.Counter); diffs=[]
for repo,jobs in GATED.items():
    d=json.load(open(f"{sys.argv[1]}/rkendel1__{repo}.json"))
    gh={}
    for r in sorted(d['runs'],key=lambda r:r['created']):
        if r['created']<since or r['event'] not in('push','pull_request'): continue
        for j in r['jobs']:
            n=j['name'].split(' (')[0]
            if n in jobs and j['conclusion'] in('success','failure'): gh[(r['sha'],n)]=j['conclusion']
    cache={}
    for (sha,n),c in gh.items():
        if sha not in cache: cache[sha]=statuses(repo,sha)
        b=cache[sha].get('boundry-ci/'+jobs[n],'absent')
        bm={'success':'success','failure':'failure','error':'error'}.get(b,b)
        k='agree' if bm==c else f'gh={c} bci={bm}'
        res[(repo,n)][k]+=1
        if k!='agree' and bm in('success','failure','error'): diffs.append((repo,n,sha[:12],c,bm))
for k in sorted(res): print(k, dict(res[k]))
print("verdict disagreements (sample):"); [print(' ',x) for x in diffs[:25]]

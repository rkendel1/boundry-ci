import json,sys,glob,math,collections,os
GATED={'feltkit':{'test','e2e'},'appboundry':{'build','portal'},'authboundry':{'verify','portal'},'org-agent':{'consistency','tests'}}
since=sys.argv[2] if len(sys.argv)>2 else '2026-12-17'
tot=collections.Counter(); rows=collections.defaultdict(lambda: collections.Counter())
for f in sorted(glob.glob(sys.argv[1]+'/*.json')):
    d=json.load(open(f)); repo=d['repo'].split('/')[1]
    for r in d['runs']:
        if r['created']<since: continue
        for j in r['jobs']:
            if not j.get('started') or not j.get('completed'): mins=0
            else:
                from datetime import datetime
                p=lambda s: datetime.fromisoformat(s.replace('Z','+00:00'))
                mins=max(0,math.ceil((p(j['completed'])-p(j['started'])).total_seconds()/60)) if j['conclusion']!='skipped' else 0
            labels=','.join(j.get('labels') or [])
            mac='macos' in labels
            key=(repo, r['workflow'].split('/')[-1], j['name'].split(' (')[0])
            rows[key][j['conclusion']]+=1
            rows[key]['min']+=mins
            rows[key]['mac_min']+=mins if mac else 0
            if j['conclusion']!='skipped' and (j.get('runner') or '').startswith('GitHub Actions'): rows[key]['gh_hosted']+=1
            if j.get('group') and j['group']!='GitHub Actions': rows[key]['selfhosted']+=1
print(f"since {since}")
for k in sorted(rows):
    c=rows[k]; g='GATED' if k[2] in GATED.get(k[0],()) else ''
    usd=(c['min']-c['mac_min'])*0.006+c['mac_min']*0.062
    print(f"{k[0]:12} {k[1]:32} {k[2][:34]:34} {g:5} succ={c['success']:3} fail={c['failure']:3} canc={c['cancelled']:3} skip={c['skipped']:3} min={c['min']:5} mac={c['mac_min']:4} ${usd:6.2f} selfhosted={c['selfhosted']}")
    tot['min']+=c['min']; tot['mac']+=c['mac_min']; tot['usd']+=usd; tot['sh']+=c['selfhosted']
print(dict(tot))

"""Download an OpenStreetMap extract for a box, splitting it into quarters whenever the API says it is too big.
Usage: python3 osm_fetch.py minlon minlat maxlon maxlat outdir"""
import os, sys, time, urllib.request, urllib.error

UA = 'LKE-Ops-Map/1.0 (github.com/johngazzara/lke-ops-map)'
count = 0

def get(b, outdir, depth=0):
    global count
    url = 'https://api.openstreetmap.org/api/0.6/map?bbox=%.5f,%.5f,%.5f,%.5f' % b
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': UA}), timeout=180) as r:
            data = r.read()
    except urllib.error.HTTPError as e:
        msg = e.read().decode(errors='replace')[:200]
        if e.code == 400 and 'too many nodes' in msg and depth < 6:
            x0, y0, x1, y1 = b; xm, ym = (x0 + x1) / 2, (y0 + y1) / 2
            for q in [(x0, y0, xm, ym), (xm, y0, x1, ym), (x0, ym, xm, y1), (xm, ym, x1, y1)]:
                get(q, outdir, depth + 1)
            return
        raise SystemExit(f'HTTP {e.code} for {url}: {msg}')
    count += 1
    with open(os.path.join(outdir, f'tile{count:03d}.osm'), 'wb') as f:
        f.write(data)
    print(f'tile {count}: {b} {len(data)} bytes', flush=True)
    time.sleep(1)                                   # be gentle with the API

os.makedirs(sys.argv[5], exist_ok=True)
get(tuple(map(float, sys.argv[1:5])), sys.argv[5])

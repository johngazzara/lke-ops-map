"""All building footprints from OSM /api/0.6/map XML tiles, for matching building numbers.
Prints JSON: [{"id", "c": [lat, lon], "a": area_m2, "p": [[lat, lon], ...], "t": {ref/name/building}}].
Usage: python3 osm_buildings.py tiles/*.osm > buildings.json
"""
import json, math, sys
import xml.etree.ElementTree as ET
nodes, out, seen = {}, [], set()
roots = [ET.parse(p).getroot() for p in sys.argv[1:]]
for root in roots:
    for n in root.iter('node'):
        nodes[n.get('id')] = (float(n.get('lat')), float(n.get('lon')))
for root in roots:
    for w in root.iter('way'):
        t = {x.get('k'): x.get('v') for x in w.findall('tag')}
        if 'building' not in t or w.get('id') in seen:
            continue
        seen.add(w.get('id'))
        p = [nodes[nd.get('ref')] for nd in w.findall('nd') if nd.get('ref') in nodes]
        if len(p) < 3:
            continue
        lat0 = sum(q[0] for q in p) / len(p); kx = 111320 * math.cos(math.radians(lat0)); ky = 110540
        a = 0.5 * abs(sum((p[i][1] * kx) * (p[(i + 1) % len(p)][0] * ky) - (p[(i + 1) % len(p)][1] * kx) * (p[i][0] * ky) for i in range(len(p))))
        out.append({'id': w.get('id'), 'c': [round(lat0, 6), round(sum(q[1] for q in p) / len(p), 6)], 'a': round(a),
                    'p': [[round(q[0], 6), round(q[1], 6)] for q in p],
                    't': {k: v for k, v in t.items() if k in ('ref', 'name', 'building', 'addr:housenumber')}})
json.dump(out, sys.stdout, separators=(',', ':'))

"""Turn an OpenStreetMap /api/0.6/map XML extract into the small JSON the map page reads.

Keeps only: military areas (ways + relations), runways, control towers, rail lines near our
building, and Pinehurst Rd / New Egypt Rd. Output matches Overpass 'out geom' JSON.
Usage: python3 osm_extract.py in1.osm [in2.osm ...] > lakehurst.json
"""
import json, re, sys, math
import xml.etree.ElementTree as ET

nodes, ways, rels = {}, {}, {}
for path in sys.argv[1:]:
    root = ET.parse(path).getroot()
    for n in root.iter('node'):
        nodes[n.get('id')] = (float(n.get('lat')), float(n.get('lon')), {t.get('k'): t.get('v') for t in n.findall('tag')})
    for w in root.iter('way'):
        ways[w.get('id')] = ([nd.get('ref') for nd in w.findall('nd')], {t.get('k'): t.get('v') for t in w.findall('tag')})
    for r in root.iter('relation'):
        rels[r.get('id')] = ([(m.get('type'), m.get('ref'), m.get('role')) for m in r.findall('member')],
                             {t.get('k'): t.get('v') for t in r.findall('tag')})

# Named places to label on the map (hangars, eatery, numbered buildings).
LABEL_RE = re.compile(r'^(Hangar (Number )?\d+|333 Eatery|Building \d+)$|hindenburg|gate', re.I)

def geom(refs):
    return [{'lat': nodes[r][0], 'lon': nodes[r][1]} for r in refs if r in nodes]

def near_building(g, km=6.0):
    lat0, lon0 = 40.0320, -74.40106
    return any(math.hypot((p['lat'] - lat0) * 111.0, (p['lon'] - lon0) * 85.0) < km for p in g)

def is_tower(t):
    return t.get('aeroway') == 'control_tower' or (t.get('man_made') == 'tower' and t.get('tower:type') == 'aircraft_control')

out = []
for wid, (refs, t) in ways.items():
    g = geom(refs)
    if len(g) < 2:
        continue
    keep = (t.get('landuse') == 'military' or 'military' in t or t.get('aeroway') == 'runway'
            or ('railway' in t and near_building(g, 3.5))
            or ('highway' in t and re.search(r'pinehurst|new egypt', t.get('name', ''), re.I)))
    # The jump circle: any closed area whose centre is within ~400 m of where it sits on imagery.
    jc = (refs[0] == refs[-1] and len(g) > 8 and abs(sum(p['lat'] for p in g) / len(g) - 40.0359) < 0.0036
          and abs(sum(p['lon'] for p in g) / len(g) + 74.3712) < 0.0047)
    if jc:
        t = dict(t, _jump='1')
    # Named or numbered buildings / places anywhere on base (hangars, eateries, building numbers), for labels.
    if LABEL_RE.search(t.get('name', '')):
        t = dict(t, _named='1'); keep = True
    # Buildings at the SE end of RALS (EMALS, steam catapults, 355) so labels can snap onto them.
    if 'building' in t and len(g) > 2:
        cy, cx = sum(p['lat'] for p in g) / len(g), sum(p['lon'] for p in g) / len(g)
        if math.hypot((cy - 40.0170) * 111.0, (cx + 74.3770) * 85.0) < 0.9:
            t = dict(t, _bld='1'); keep = True
    if keep or jc:
        out.append({'type': 'way', 'id': int(wid), 'tags': t, 'geometry': g})
    elif is_tower(t):
        c = {'lat': sum(p['lat'] for p in g) / len(g), 'lon': sum(p['lon'] for p in g) / len(g)}
        out.append({'type': 'node', 'id': int(wid), 'tags': t, **c})
for nid, (lat, lon, t) in nodes.items():
    if LABEL_RE.search(t.get('name', '') + ' ' + t.get('inscription', '')[:80]) or t.get('military') == 'checkpoint':
        out.append({'type': 'node', 'id': int(nid), 'tags': dict(t, _named='1'), 'lat': lat, 'lon': lon})
        continue
    if is_tower(t):
        out.append({'type': 'node', 'id': int(nid), 'tags': t, 'lat': lat, 'lon': lon})
for rid, (members, t) in rels.items():
    if t.get('landuse') == 'military' or 'military' in t:
        ms = [{'type': 'way', 'ref': int(ref), 'role': role, 'geometry': geom(ways[ref][0])}
              for typ, ref, role in members if typ == 'way' and ref in ways]
        ms = [m for m in ms if len(m['geometry']) > 1]
        if ms:
            out.append({'type': 'relation', 'id': int(rid), 'tags': t, 'members': ms})

json.dump({'generator': 'osm_extract.py from api.openstreetmap.org', 'elements': out}, sys.stdout, separators=(',', ':'))
print(f'{len(out)} elements', file=sys.stderr)

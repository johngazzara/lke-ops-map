// Cloudflare Worker for the LKE Ops Map.
//   /tiles/{z}/{x}/{y}.png?s=voyager|dark_all -> CARTO basemap; the CARTO key is a Worker secret, never in the page
//   /adsb?lat=&lon=&dist=   -> live aircraft (adsb.fi, then airplanes.live, then adsb.lol)
//   /osm                    -> Lakehurst boundary, Pinehurst Rd / New Egypt Rd, runways (incl. RALS) and test tracks from OpenStreetMap, cached 7 days
//
// Setup (free plan is plenty):
//   1. dash.cloudflare.com > Workers & Pages > Create > Start with Hello World > Deploy.
//   2. Edit code > paste this whole file > Deploy.
//   3. Worker > Settings > Variables and Secrets > Add > Type "Secret",
//      name CARTO_KEY, value = your CARTO key > Deploy.
//   4. Put the Worker's URL (https://<name>.<you>.workers.dev) into index.html as CFG.worker.

const SITE = 'https://johngazzara.github.io';           // the only site allowed to use this Worker
const ALLOWED_ORIGINS = [SITE, 'null'];                   // 'null' = index.html opened from disk

const FEEDS = [
  (la, lo, r) => `https://opendata.adsb.fi/api/v2/lat/${la}/lon/${lo}/dist/${r}`,
  (la, lo, r) => `https://api.airplanes.live/v2/point/${la}/${lo}/${r}`,
  (la, lo, r) => `https://api.adsb.lol/v2/point/${la}/${lo}/${r}`
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/tiles/')) return tiles(request, env, ctx, url);
    if (url.pathname === '/adsb') return adsb(request, url);
    if (url.pathname === '/osm') return osm(request, ctx);
    return new Response('Not found', { status: 404 });
  }
};

// ---------- basemap tiles ----------
async function tiles(request, env, ctx, url) {
  // Map tiles are loaded as images, which send a Referer (not an Origin). Only serve our own site.
  const ref = request.headers.get('Referer') || '';
  if (!ref.startsWith(SITE + '/')) return new Response('Forbidden', { status: 403 });

  const m = url.pathname.match(/^\/tiles\/(\d{1,2})\/(\d+)\/(\d+)(@2x)?\.png$/);
  if (!m || Number(m[1]) > 18) return new Response('Bad tile', { status: 400 });
  if (!env.CARTO_KEY) return new Response('CARTO_KEY secret not set', { status: 500 });
  const STYLES = ['voyager', 'dark_all', 'light_all'];
  const style = STYLES.includes(url.searchParams.get('s')) ? url.searchParams.get('s') : 'voyager';

  const cache = caches.default;
  const cacheKey = new Request(`https://tile-cache/${style}/${m[1]}/${m[2]}/${m[3]}${m[4] || ''}.png`);
  let res = await cache.match(cacheKey);
  if (!res) {
    // Sent as coming from SITE so a CARTO key restricted to that host still works from the Worker.
    const upstream = await fetch(
      `https://basemaps.cartocdn.com/rastertiles/${style}/${m[1]}/${m[2]}/${m[3]}${m[4] || ''}.png?key=${env.CARTO_KEY}`,
      { headers: { 'Referer': SITE + '/', 'Origin': SITE } });
    if (!upstream.ok) return new Response('Upstream ' + upstream.status, { status: 502 });
    res = new Response(upstream.body, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=604800' }
    });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));    // later loads don't count against CARTO
  }
  return res;
}

// ---------- aircraft ----------
async function adsb(request, url) {
  const origin = request.headers.get('Origin') || 'null';
  const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : SITE,
                 'Vary': 'Origin', 'Cache-Control': 'no-store' };
  if (!ALLOWED_ORIGINS.includes(origin)) return new Response('Forbidden', { status: 403, headers: cors });

  const la = Number(url.searchParams.get('lat')), lo = Number(url.searchParams.get('lon'));
  const r = Math.min(Number(url.searchParams.get('dist')) || 40, 100);
  if (!isFinite(la) || !isFinite(lo)) return new Response('Bad request', { status: 400, headers: cors });

  for (const feed of FEEDS) {
    try {
      const res = await fetch(feed(la.toFixed(4), lo.toFixed(4), r), { headers: { 'User-Agent': 'LKE-Ops-Map/1.0' } });
      if (!res.ok) continue;
      return new Response(await res.text(), { headers: { ...cors, 'Content-Type': 'application/json' } });
    } catch (e) { /* try the next feed */ }
  }
  return new Response(JSON.stringify({ ac: [], error: 'all feeds failed' }),
    { status: 502, headers: { ...cors, 'Content-Type': 'application/json' } });
}

// ---------- base features (OpenStreetMap via Overpass) ----------
// Fixed query, so nothing the caller sends reaches Overpass. Geometry is clipped to the Lakehurst area
// (out geom with a box) so the joint-base boundary stays small.
const OSM_QUERY = `[out:json][timeout:90];
(
  wr["landuse"="military"](39.98,-74.47,40.08,-74.28);
  wr["military"](39.98,-74.47,40.08,-74.28);
  way["aeroway"="runway"](39.98,-74.47,40.08,-74.28);
  way["railway"](around:3000,40.0320,-74.40106);
  way["highway"]["name"~"Pinehurst|New Egypt",i](39.95,-74.52,40.10,-74.30);
);
out geom(39.94,-74.53,40.10,-74.26);`;

async function osm(request, ctx) {
  const origin = request.headers.get('Origin') || 'null';
  const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : SITE, 'Vary': 'Origin',
                 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' };
  if (!ALLOWED_ORIGINS.includes(origin)) return new Response('Forbidden', { status: 403, headers: cors });

  const cache = caches.default, key = new Request('https://osm-cache/lakehurst-v5');
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, { headers: cors });

  for (const host of ['https://overpass-api.de', 'https://overpass.kumi.systems', 'https://overpass.private.coffee']) {
    try {
      const res = await fetch(host + '/api/interpreter', {
        method: 'POST', body: 'data=' + encodeURIComponent(OSM_QUERY),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'LKE-Ops-Map/1.0' } });
      if (!res.ok || !(res.headers.get('Content-Type') || '').includes('json')) continue;
      // Stream straight through (no parsing) and keep a copy in the cache for 7 days.
      const [toClient, toCache] = res.body.tee();
      ctx.waitUntil(cache.put(key, new Response(toCache, { headers: { 'Cache-Control': 'public, max-age=604800' } })));
      return new Response(toClient, { headers: cors });
    } catch (e) { /* try the next server */ }
  }
  return new Response(JSON.stringify({ elements: [], error: 'overpass unavailable' }), { status: 502, headers: cors });
}

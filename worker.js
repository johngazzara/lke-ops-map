// Cloudflare Worker for the LKE Ops Map.
//   /tiles/{z}/{x}/{y}.png?s=voyager|voyager_nolabels|dark_all -> CARTO basemap; the CARTO key is a Worker secret, never in the page
//   /testing                -> GET today's active test sites; POST {code, sites} sets them (passcode)
//   /news                   -> recent NAWCAD Lakehurst / NAWCAD stories + USNI News headlines (RSS), cached 15 min; ?status=1 checks the feeds
//   /submit (POST)          -> add a ticker headline from submit.html (needs the SUBMIT_CODE secret); kept 24 h in KV
//   /headlines              -> current submitted headlines
//   /photo (POST)           -> add a photo from submit.html (passcode in X-Code); kept 24 h in KV
//   /photos, /photo/<id>    -> list of current photos, and one photo's image
//   /adsb?lat=&lon=&dist=   -> live aircraft (adsb.fi, then airplanes.live, then adsb.lol)
//   /awc/metar|taf?ids=&format=json -> aviationweather.gov METAR / TAF (it blocks direct browser use)
//
// Setup (free plan is plenty):
//   1. dash.cloudflare.com > Workers & Pages > Create > Start with Hello World > Deploy.
//   2. Edit code > paste this whole file > Deploy.
//   3. Worker > Settings > Variables and Secrets > Add > Type "Secret",
//      name CARTO_KEY, value = your CARTO key > Deploy.
//   4. Put the Worker's URL (https://<name>.<you>.workers.dev) into index.html as CFG.worker.

const SITE = 'https://johngazzara.github.io';           // the only site allowed to use this Worker
const ALLOWED_ORIGINS = [SITE, 'null'];                   // 'null' = index.html opened from disk

// Dec 2026: adsb.fi answers Cloudflare with 403 and airplanes.live wants an API key, so adsb.lol goes first.
// Check /adsb/status to see which feeds answer.
// Keyed backup: flyitalyadsb (free key by email, header X-Api-Key). Used after FreeFlightMap when the Worker secret FLYITALY_KEY is set.
const FLYITALY = (la, lo, r) => `https://api.flyitalyadsb.com/v2/lat/${la}/lon/${lo}/dist/${Math.ceil(r * 1.852)}`;   // its /v2 radius is in km
// Emergency-only fallback: avioadsb.org, keyless (1 request / 10 s, 100 a day per network). Only tried after the
// main feeds fail, and this instance stops using it after 80 calls in a UTC day.
const AVIO = (la, lo, r) => `https://avioadsb.org/v1/point/${la}/${lo}/${Math.min(+r, 100)}`;
let AVIO_DAY = '', AVIO_N = 0, AVIO_NEXT = 0;
function avioOk() { const d = new Date().toISOString().slice(0, 10), now = Date.now();
  if (d !== AVIO_DAY) { AVIO_DAY = d; AVIO_N = 0; }
  if (AVIO_N >= 80 || now < AVIO_NEXT) return false;
  AVIO_N++; AVIO_NEXT = now + 10e3; return true; }
// FreeFlightMap (key in the Worker secret FREEFLIGHTMAP_KEY, header X-API-Key; radius up to 250 nm with a key).
// Its answer is converted to the ADS-B Exchange v2 shape ({ac:[...]}) the page reads.
const FFM = (la, lo, r) => `https://api.freeflightmap.com/v1/positions?lat=${la}&lon=${lo}&radiusNm=${r}`;
function ffmToAc(body) {
  const j = JSON.parse(body), ac = [];
  for (const a of j.aircraft || []) {
    if (a.lat == null || a.lon == null) continue;
    ac.push({ hex: a.hex, flight: a.callsign || undefined, r: a.registration || undefined, t: a.type || undefined,
      category: a.category || undefined, squawk: a.squawk || undefined, lat: a.lat, lon: a.lon,
      alt_baro: a.onGround ? 'ground' : a.altitude ?? undefined, track: a.track ?? undefined, gs: a.groundSpeed ?? undefined,
      baro_rate: a.verticalRate ?? undefined, dbFlags: a.military ? 1 : 0, src: 'freeflightmap' });
  }
  return JSON.stringify({ ac, total: ac.length, src: 'freeflightmap' });
}
function feedsFor(env) {
  const list = FEEDS.map(f => [f, {}]);
  if (env && env.FREEFLIGHTMAP_KEY) list.splice(1, 0, [FFM, { 'X-API-Key': env.FREEFLIGHTMAP_KEY }, ffmToAc]);   // backup #1
  if (env && env.FLYITALY_KEY) list.splice(env.FREEFLIGHTMAP_KEY ? 2 : 1, 0, [FLYITALY, { 'X-Api-Key': env.FLYITALY_KEY }]);   // backup #2

  // OpenSky (OPENSKY/openskyToAc below) times out from Cloudflare (Dec 2026), so it is not in the chain.
  // avioadsb (AVIO below) answers Cloudflare with 429: its 100/day anonymous limit is per network, and Cloudflare shares addresses. Not in the chain.
  return list;
}
const ADSB_MEM = new Map();
let ADSB_BACKOFF = 0;
// OpenSky: a box around the point; answer converted to the ADS-B Exchange v2 shape ({ac:[...]}) the page reads.
const OPENSKY = (la, lo, r, lat) => { const dy = r / 60, dx = r / 60 / Math.cos(lat * Math.PI / 180);
  return `https://opensky-network.org/api/states/all?lamin=${(+la - dy).toFixed(3)}&lomin=${(+lo - dx).toFixed(3)}&lamax=${(+la + dy).toFixed(3)}&lomax=${(+lo + dx).toFixed(3)}`; };
function openskyToAc(body, la, lo, r) {
  const j = JSON.parse(body), ac = [];
  for (const s of j.states || []) {
    const [hex, cs, , , , lon, lat, baro, ground, vel, trk, vr, , geo, sq] = s;
    if (lat == null || lon == null) continue;
    const dNm = Math.hypot((lat - la) * 60, (lon - lo) * 60 * Math.cos(la * Math.PI / 180));
    if (dNm > r) continue;
    ac.push({ hex, flight: (cs || '').trim() || undefined, lat, lon,
      alt_baro: ground ? 'ground' : baro != null ? Math.round(baro * 3.28084) : geo != null ? Math.round(geo * 3.28084) : undefined,
      gs: vel != null ? Math.round(vel * 1.94384 * 10) / 10 : undefined, track: trk ?? undefined,
      baro_rate: vr != null ? Math.round(vr * 196.85) : undefined, squawk: sq || undefined, src: 'opensky' });
  }
  return JSON.stringify({ ac, total: ac.length, src: 'opensky' });
}
// adsb.fi is paused (not called at all) from 15 Dec 2026 so a temporary block can expire. Test with /adsb/status?fi=1 (one call).
const ADSBFI = (la, lo, r) => `https://opendata.adsb.fi/api/v2/lat/${la}/lon/${lo}/dist/${r}`;
const FEEDS = [
  (la, lo, r) => `https://api.adsb.lol/v2/point/${la}/${lo}/${r}`,
  (la, lo, r) => `https://api.airplanes.live/v2/point/${la}/${lo}/${r}`
];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/tiles/')) return tiles(request, env, ctx, url);
    if (url.pathname === '/adsb') return adsb(request, url, env);
    if (url.pathname === '/ltg') return ltgShared(request, env);
    if (url.pathname === '/testing') return testing(request, env);
    if (url.pathname === '/adsb/status') {          // which aircraft feeds answer from Cloudflare right now (status only)
      const out = {};
      const checks = feedsFor(env); if (url.searchParams.get('fi') === '1') checks.push([ADSBFI, {}]);
      if (url.searchParams.get('try') === '1')   // one-off check of other candidate feeds
        checks.push([(la, lo, r) => `https://api.adsb.one/v2/point/${la}/${lo}/${r}`, {}]);
      // avioadsb (100 calls/day) is only checked with ?avio=1
      for (const [feed, hdr, conv] of checks.filter(c => c[0] !== AVIO || url.searchParams.get('avio') === '1')) {
        const t = Date.now();
        try { const r = await fetch(feed('40.0320', '-74.4011', 25, 40.032), { headers: { 'User-Agent': 'LKE-Ops-Map/1.0', ...hdr }, signal: AbortSignal.timeout(6000) });
          let body = (await r.text()).trim(); if (conv && r.ok && body.startsWith('{')) { try { body = conv(body, 40.032, -74.4011, 25); } catch (e) {} } let count = null; try { const j = JSON.parse(body); count = (j.ac || j.aircraft || []).length; } catch (e) {}
          out[new URL(feed('0','0',1,0)).host] = { status: r.status, aircraft: count, ms: Date.now() - t, start: r.ok && count ? undefined : body.slice(0, 120) };
        } catch (e) { out[new URL(feed('0','0',1,0)).host] = { error: String(e), ms: Date.now() - t }; }
      }
      return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/news') return news(request);
    if (url.pathname === '/submit') return submit(request, env);
    if (url.pathname === '/headlines') return headlines(request, env, ctx);
    if (url.pathname === '/photo') return photoUpload(request, env);
    if (url.pathname === '/photos') return photoList(request, env, ctx);
    if (url.pathname.startsWith('/photo/')) return photoGet(request, env, url);
    if (url.pathname === '/awc/metar' || url.pathname === '/awc/taf') return awc(request, url, ctx);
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
  const STYLES = ['voyager', 'voyager_nolabels', 'dark_all', 'dark_nolabels', 'light_all'];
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
async function adsb(request, url, env) {
  const origin = request.headers.get('Origin') || 'null';
  const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : SITE,
                 'Vary': 'Origin', 'Cache-Control': 'no-store' };
  if (!ALLOWED_ORIGINS.includes(origin)) return new Response('Forbidden', { status: 403, headers: cors });

  const la = Number(url.searchParams.get('lat')), lo = Number(url.searchParams.get('lon'));
  const r = Math.min(Number(url.searchParams.get('dist')) || 40, 100);
  if (!isFinite(la) || !isFinite(lo)) return new Response('Bad request', { status: 400, headers: cors });

  // Memory of this Worker instance (the Cache API does nothing on workers.dev):
  // reuse an answer under 5 s old so screens share one upstream request, and keep the last good one 10 min for outages.
  const key = `${la.toFixed(2)},${lo.toFixed(2)},${r}`, mem = ADSB_MEM.get(key), now = Date.now();
  const send = (body, stale) => new Response(body, { headers: { ...cors, 'Content-Type': 'application/json', ...(stale ? { 'X-Stale': '1' } : {}) } });
  if (mem && now - mem.t < 8000) return send(mem.body);
  if (ADSB_BACKOFF > now && mem) return send(mem.body, true);   // a feed said "too many requests": wait, serve the last list
  for (const [feed, hdr, convert, allowed] of feedsFor(env)) {
    if (allowed && !allowed()) continue;
    try {
      const res = await fetch(feed(la.toFixed(4), lo.toFixed(4), r, la),
        { headers: { 'User-Agent': 'LKE-Ops-Map/1.0', ...hdr }, signal: AbortSignal.timeout(7000) });
      if (res.status === 429) { ADSB_BACKOFF = now + 30e3; continue; }
      if (!res.ok) continue;
      let body = (await res.text()).trim();
      if (!body.startsWith('{')) continue;
      if (convert) body = convert(body, la, lo, r);
      ADSB_MEM.set(key, { t: now, body });
      return send(body);
    } catch (e) { /* try the next feed */ }
  }
  if (mem && now - mem.t < 600e3) return send(mem.body, true);
  return new Response(JSON.stringify({ ac: [], error: 'all feeds failed' }),
    { status: 502, headers: { ...cors, 'Content-Type': 'application/json' } });
}

// ---------- aviation weather (METAR / TAF) ----------
async function awc(request, url, ctx) {
  const origin = request.headers.get('Origin') || 'null';
  const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : SITE, 'Vary': 'Origin',
                 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' };
  if (!ALLOWED_ORIGINS.includes(origin)) return new Response('Forbidden', { status: 403, headers: cors });
  const ids = (url.searchParams.get('ids') || '').toUpperCase();
  if (!/^[A-Z0-9]{3,4}(,[A-Z0-9]{3,4}){0,19}$/.test(ids)) return new Response('Bad ids', { status: 400, headers: cors });
  const kind = url.pathname.endsWith('taf') ? 'taf' : 'metar';
  const res = await fetch(`https://aviationweather.gov/api/data/${kind}?ids=${ids}&format=json`,
    { headers: { 'User-Agent': 'LKE-Ops-Map/1.0 (github.com/johngazzara/lke-ops-map)' }, cf: { cacheTtl: 120, cacheEverything: true } });
  if (!res.ok) return new Response(JSON.stringify({ error: 'aviationweather.gov ' + res.status }), { status: 502, headers: cors });
  return new Response(res.body, { headers: cors });
}

// ---------- news ticker (USNI News RSS -> small JSON) ----------
const NEWS_FEED = 'https://news.usni.org/feed';
function decodeXml(t) {
  return t.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
}
// Feeds for the ticker. Local items (Lakehurst, NAWCAD) only while recent, so old stories don't repeat for months.
const NEWS_FEEDS = [
  { tag: 'LAKEHURST', url: 'https://www.navair.navy.mil/taxonomy/term/376/feed', maxDays: 60 },   // NAVAIR site, NAWCAD Lakehurst stories
  { tag: 'NAWCAD',    url: 'https://www.dvidshub.net/rss/unit/3195',             maxDays: 21, only: '/news/' },   // DVIDS, all of NAWCAD (stories only, not photos/videos)
  { tag: '',          url: NEWS_FEED,                                             maxDays: 0 }     // USNI News (always)
];
async function readFeed(f) {
  const res = await fetch(f.url, { headers: { 'User-Agent': 'LKE-Ops-Map/1.0 (github.com/johngazzara/lke-ops-map)', 'Accept': 'application/rss+xml, application/xml, text/xml' },
                                   cf: { cacheTtl: 900, cacheEverything: true }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const xml = await res.text(), now = Date.now();
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)]
    .filter(m => !f.only || ((m[1].match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '').includes(f.only))
    .slice(0, 20).map(m => ({
    title: decodeXml((m[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/\s*\[(Image|Video) \d+ of \d+\]\s*$/i, '').trim(),
    date: decodeXml((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || ''),
    src: f.tag
  })).filter(x => x.title && (!f.maxDays || (Date.parse(x.date) && now - Date.parse(x.date) < f.maxDays * 864e5)));
}
async function news(request) {
  const origin = request.headers.get('Origin') || 'null';
  const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : SITE, 'Vary': 'Origin',
                 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900' };
  if (!ALLOWED_ORIGINS.includes(origin)) return new Response('Forbidden', { status: 403, headers: cors });
  const results = await Promise.allSettled(NEWS_FEEDS.map(readFeed));
  if (new URL(request.url).searchParams.get('status') === '1')    // which feeds answer from Cloudflare
    return new Response(JSON.stringify(results.map((r, i) => ({ feed: NEWS_FEEDS[i].url, ok: r.status === 'fulfilled',
      items: r.status === 'fulfilled' ? r.value.length : 0, error: r.status === 'rejected' ? String(r.reason) : undefined }))), { headers: cors });
  const seen = new Set();
  const items = results.flatMap(r => r.status === 'fulfilled' ? r.value : [])   // local first (feed order), then USNI
    .filter(x => { const k = x.title.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });   // no repeats
  if (!items.length) return new Response(JSON.stringify({ items: [], error: 'feeds unavailable' }), { status: 502, headers: cors });
  return new Response(JSON.stringify({ source: 'News', items }), { headers: cors });
}

// ---------- submitted headlines (submit.html -> KV, 24 h) ----------
const HEADLINE_TTL = 24 * 3600, MAX_LEN = 140, PER_HOUR = 6;
function corsFor(request, extra = {}) {
  const origin = request.headers.get('Origin') || 'null';
  return { ok: ALLOWED_ORIGINS.includes(origin), headers: { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : SITE,
    'Vary': 'Origin', 'Content-Type': 'application/json', ...extra } };
}
const jres = (obj, status, headers) => new Response(JSON.stringify(obj), { status, headers });
function sameText(a, b) {                                    // length-independent compare for the passcode
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return d === 0;
}
async function submit(request, env) {
  const c = corsFor(request, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store' });
  if (request.method === 'OPTIONS') return new Response(null, { status: c.ok ? 204 : 403, headers: c.headers });
  if (!c.ok) return jres({ error: 'Forbidden' }, 403, c.headers);
  if (request.method !== 'POST') return jres({ error: 'Use POST' }, 405, c.headers);
  if (!env.HEADLINES || !env.SUBMIT_CODE) return jres({ error: 'Submissions are not set up yet.' }, 503, c.headers);
  let body; try { body = await request.json(); } catch (e) { return jres({ error: 'Bad request' }, 400, c.headers); }
  if (!sameText(String(body.code || ''), env.SUBMIT_CODE)) return jres({ error: 'Wrong passcode.' }, 401, c.headers);
  const text = String(body.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length < 3) return jres({ error: 'Headline is too short.' }, 400, c.headers);
  if (text.length > MAX_LEN) return jres({ error: `Keep it under ${MAX_LEN} characters.` }, 400, c.headers);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown', rk = 'rl:' + ip;
  const n = Number(await env.HEADLINES.get(rk)) || 0;
  if (n >= PER_HOUR) return jres({ error: 'Too many submissions. Try again later.' }, 429, c.headers);
  await env.HEADLINES.put(rk, String(n + 1), { expirationTtl: 3600 });  LIST_MEM.delete('h');
  const t = Date.now();
  await env.HEADLINES.put(`h:${t}:${Math.random().toString(36).slice(2, 8)}`, JSON.stringify({ text, t }), { expirationTtl: HEADLINE_TTL });  LIST_MEM.delete('h');
  return jres({ ok: true, expires: t + HEADLINE_TTL * 1000 }, 200, c.headers);
}
async function headlines(request, env, ctx) {
  const c = corsFor(request, { 'Cache-Control': 'public, max-age=60' });
  if (!c.ok) return jres({ error: 'Forbidden' }, 403, c.headers);
  if (!env.HEADLINES) return jres({ items: [] }, 200, c.headers);
  const hit = LIST_MEM.get('h');                                     // memory, not the Cache API (no-op on workers.dev)
  if (hit && Date.now() - hit.t < 120e3) return new Response(hit.body, { headers: c.headers });
  const list = await env.HEADLINES.list({ prefix: 'h:', limit: 50 });
  const items = (await Promise.all(list.keys.map(k => env.HEADLINES.get(k.name, 'json')))).filter(Boolean)
    .filter(x => Date.now() - x.t < HEADLINE_TTL * 1000).sort((a, b) => a.t - b.t);
  const body = JSON.stringify({ items });
  LIST_MEM.set('h', { t: Date.now(), body });
  return new Response(body, { headers: c.headers });
}
// KV allows ~1,000 list operations a day on the free plan; keep lists in memory for 2 min so screens don't use them up.
const LIST_MEM = new Map();

// ---------- submitted photos (submit.html -> KV, 24 h; shown in the side panel) ----------
const MAX_PHOTO = 900 * 1024;
function imageType(b) {                                       // trust the bytes, not the header
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) return 'image/webp';
  return null;
}
async function photoUpload(request, env) {
  const c = corsFor(request, { 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Code, X-Caption', 'Cache-Control': 'no-store' });
  if (request.method === 'OPTIONS') return new Response(null, { status: c.ok ? 204 : 403, headers: c.headers });
  if (!c.ok) return jres({ error: 'Forbidden' }, 403, c.headers);
  if (request.method !== 'POST') return jres({ error: 'Use POST' }, 405, c.headers);
  if (!env.HEADLINES || !env.SUBMIT_CODE) return jres({ error: 'Submissions are not set up yet.' }, 503, c.headers);
  if (!sameText(String(request.headers.get('X-Code') || ''), env.SUBMIT_CODE)) return jres({ error: 'Wrong passcode.' }, 401, c.headers);
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > MAX_PHOTO) return jres({ error: 'Photo is too large.' }, 413, c.headers);
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.length > MAX_PHOTO || buf.length < 100) return jres({ error: 'Photo is too large or empty.' }, 413, c.headers);
  const type = imageType(buf);
  if (!type) return jres({ error: 'Only JPEG, PNG or WebP photos.' }, 415, c.headers);
  let caption = ''; try { caption = decodeURIComponent(request.headers.get('X-Caption') || ''); } catch (e) {}
  caption = caption.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown', rk = 'rl:' + ip;
  const n = Number(await env.HEADLINES.get(rk)) || 0;
  if (n >= PER_HOUR) return jres({ error: 'Too many submissions. Try again later.' }, 429, c.headers);
  await env.HEADLINES.put(rk, String(n + 1), { expirationTtl: 3600 });  LIST_MEM.delete('h');
  const t = Date.now(), id = `${t}-${Math.random().toString(36).slice(2, 8)}`;
  await env.HEADLINES.put('p:' + id, buf, { expirationTtl: HEADLINE_TTL, metadata: { t, type, caption } });  LIST_MEM.delete('p');
  return jres({ ok: true, id }, 200, c.headers);
}
async function photoList(request, env, ctx) {
  const c = corsFor(request, { 'Cache-Control': 'public, max-age=60' });
  if (!c.ok) return jres({ error: 'Forbidden' }, 403, c.headers);
  if (!env.HEADLINES) return jres({ items: [] }, 200, c.headers);
  const hit = LIST_MEM.get('p');
  if (hit && Date.now() - hit.t < 120e3) return new Response(hit.body, { headers: c.headers });
  const list = await env.HEADLINES.list({ prefix: 'p:', limit: 30 });
  const items = list.keys.filter(k => k.metadata && Date.now() - k.metadata.t < HEADLINE_TTL * 1000)
    .map(k => ({ id: k.name.slice(2), caption: k.metadata.caption || '', t: k.metadata.t })).sort((a, b) => a.t - b.t);
  const body = JSON.stringify({ items });
  LIST_MEM.set('p', { t: Date.now(), body });
  return new Response(body, { headers: c.headers });
}
async function photoGet(request, env, url) {
  const ref = request.headers.get('Referer') || '';
  if (!ref.startsWith(SITE + '/')) return new Response('Forbidden', { status: 403 });   // only shown on our own pages
  const id = url.pathname.slice(7);
  if (!/^\d{10,16}-[a-z0-9]{1,8}$/.test(id) || !env.HEADLINES) return new Response('Not found', { status: 404 });
  const r = await env.HEADLINES.getWithMetadata('p:' + id, 'arrayBuffer');
  if (!r.value) return new Response('Not found', { status: 404 });
  const origin = request.headers.get('Origin');
  return new Response(r.value, { headers: { 'Content-Type': (r.metadata && r.metadata.type) || 'image/jpeg', 'Cache-Control': 'public, max-age=86400',
    ...(origin && ALLOWED_ORIGINS.includes(origin) ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {}) } });   // TV reads the pixels to clear white backgrounds
}

// ---------- shared lightning record (SOP) ----------
// Screens report strikes they see near the test sites; every screen reads the same record, so a TV that was off still shows them.
// One KV key ("ltg"), no list operations. Sites and radii match CFG.sop in index.html.
const LTG_SITES = { '672': [40.03200, -74.40106], 'RALS': [40.02347, -74.39376] };
const LTG_TIMER_SITE = 'RALS', LTG_TIMER_NM = 5, LTG_SITE_NM = 0.3, LTG_KEEP_MS = 72 * 3600e3, LTG_TIMER_MS = 30 * 60e3;
let LTG_MEM = null;                        // {t, rec}: last read, reused 30 s
const ltgPost = new Map();                 // per-IP post counter (this instance)
const nmBetween = (a, b) => Math.hypot((a[0] - b[0]) * 60, (a[1] - b[1]) * 60 * Math.cos(a[0] * Math.PI / 180));
async function ltgRead(env) {
  if (LTG_MEM && Date.now() - LTG_MEM.t < 30e3) return LTG_MEM.rec;
  let rec = null; try { rec = await env.HEADLINES.get('ltg', 'json'); } catch (e) {}
  rec = rec || { hits: [], last: null };
  LTG_MEM = { t: Date.now(), rec }; return rec;
}
async function ltgShared(request, env) {
  const c = corsFor(request, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store' });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: c.headers });
  if (!c.ok) return jres({ error: 'origin' }, 403, c.headers);
  const now = Date.now(), rec = await ltgRead(env);
  rec.hits = rec.hits.filter(h => now - h.t < LTG_KEEP_MS);
  if (request.method === 'GET') return jres(rec, 200, c.headers);
  if (request.method !== 'POST') return jres({ error: 'method' }, 405, c.headers);
  // light abuse guard: 60 reports per IP per hour on this instance
  const ip = request.headers.get('CF-Connecting-IP') || '?', pc = ltgPost.get(ip) || { n: 0, t: now };
  if (now - pc.t > 3600e3) { pc.n = 0; pc.t = now; }
  if (++pc.n > 60) return jres({ error: 'rate' }, 429, c.headers);
  ltgPost.set(ip, pc);
  let b; try { b = await request.json(); } catch (e) { return jres({ error: 'json' }, 400, c.headers); }
  const lat = +b.lat, lon = +b.lon, t = +b.t;
  if (!isFinite(lat) || !isFinite(lon) || !isFinite(t) || t > now + 60e3 || now - t > 15 * 60e3) return jres({ error: 'bad strike' }, 400, c.headers);
  let changed = false;
  // nearest site within LTG_SITE_NM → site hit (deduplicated: same site within 2 s)
  const near = Object.entries(LTG_SITES).map(([id, p]) => [id, nmBetween(p, [lat, lon])]).sort((x, y) => x[1] - y[1])[0];
  if (near[1] <= LTG_SITE_NM && !rec.hits.some(h => h.site === near[0] && Math.abs(h.t - t) < 2000)) {
    rec.hits.push({ site: near[0], t, lat: +lat.toFixed(4), lon: +lon.toFixed(4) }); changed = true; }
  // timer: latest strike within LTG_TIMER_NM of RALS; stored only if it moves the clock by 30 s or more (saves KV writes)
  const dT = nmBetween(LTG_SITES[LTG_TIMER_SITE], [lat, lon]);
  if (dT <= LTG_TIMER_NM && (!rec.last || t > rec.last.t + 30e3)) { rec.last = { t, d: +dT.toFixed(2), lat: +lat.toFixed(4), lon: +lon.toFixed(4) }; changed = true; }
  if (changed) { await env.HEADLINES.put('ltg', JSON.stringify(rec), { expirationTtl: 4 * 86400 }); LTG_MEM = { t: now, rec }; }
  return jres({ ok: true, changed }, 200, c.headers);
}

// ---------- active testing sites (submit.html "Testing" tab -> TV map lines + ticker) ----------
// One KV key ("testing"): {sites:[...], day:'YYYY-MM-DD' (New York), updated}. It only counts on the day it was set,
// so nothing stays "active" overnight. Changing it needs the same passcode as headlines.
const TEST_SITES = ['JCTS1', 'JCTS3', 'JCTS4', 'JCTS5', 'RALS', 'Steam Cats', 'EMALS'];
const nyDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
let TEST_MEM = null;                          // {t, rec}: last read, reused 20 s
const testPost = new Map();
async function testing(request, env) {
  const c = corsFor(request, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Cache-Control': 'no-store' });
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: c.headers });
  if (!c.ok) return jres({ error: 'Forbidden' }, 403, c.headers);
  const today = nyDay(), now = Date.now();
  if (request.method === 'GET') {
    let rec = TEST_MEM && now - TEST_MEM.t < 20e3 ? TEST_MEM.rec : null;
    if (!rec) { try { rec = await env.HEADLINES.get('testing', 'json'); } catch (e) {} rec = rec || { sites: [] }; TEST_MEM = { t: now, rec }; }
    return jres({ sites: rec.day === today ? rec.sites : [], updated: rec.day === today ? rec.updated : null, all: TEST_SITES }, 200, c.headers);
  }
  if (request.method !== 'POST') return jres({ error: 'Use GET or POST' }, 405, c.headers);
  if (!env.HEADLINES || !env.SUBMIT_CODE) return jres({ error: 'Not set up yet.' }, 503, c.headers);
  const ip = request.headers.get('CF-Connecting-IP') || '?', pc = testPost.get(ip) || { n: 0, t: now };
  if (now - pc.t > 3600e3) { pc.n = 0; pc.t = now; }
  if (++pc.n > 30) return jres({ error: 'Too many changes this hour.' }, 429, c.headers);
  testPost.set(ip, pc);
  let body; try { body = await request.json(); } catch (e) { return jres({ error: 'Bad request' }, 400, c.headers); }
  if (!sameText(String(body.code || ''), env.SUBMIT_CODE)) return jres({ error: 'Wrong passcode.' }, 401, c.headers);
  const sites = TEST_SITES.filter(s => Array.isArray(body.sites) && body.sites.includes(s));
  const rec = { sites, day: today, updated: new Date().toISOString() };
  await env.HEADLINES.put('testing', JSON.stringify(rec), { expirationTtl: 2 * 86400 });
  TEST_MEM = { t: now, rec };
  return jres({ ok: true, sites }, 200, c.headers);
}


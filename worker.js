// Cloudflare Worker for the LKE Ops Map.
//   /tiles/{z}/{x}/{y}.png?s=voyager|voyager_nolabels|dark_all -> CARTO basemap; the CARTO key is a Worker secret, never in the page
//   /news                   -> latest USNI News headlines (from its RSS feed), cached 15 min
//   /submit (POST)          -> add a ticker headline from submit.html (needs the SUBMIT_CODE secret); kept 24 h in KV
//   /headlines              -> current submitted headlines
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
    if (url.pathname === '/news') return news(request);
    if (url.pathname === '/submit') return submit(request, env);
    if (url.pathname === '/headlines') return headlines(request, env, ctx);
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
async function news(request) {
  const origin = request.headers.get('Origin') || 'null';
  const cors = { 'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : SITE, 'Vary': 'Origin',
                 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=900' };
  if (!ALLOWED_ORIGINS.includes(origin)) return new Response('Forbidden', { status: 403, headers: cors });
  const res = await fetch(NEWS_FEED, { headers: { 'User-Agent': 'LKE-Ops-Map/1.0 (github.com/johngazzara/lke-ops-map)', 'Accept': 'application/rss+xml, text/xml' },
                                       cf: { cacheTtl: 900, cacheEverything: true } });
  if (!res.ok) return new Response(JSON.stringify({ items: [], error: 'feed ' + res.status }), { status: 502, headers: cors });
  const xml = await res.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 20).map(m => ({
    title: decodeXml((m[1].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ''),
    date: decodeXml((m[1].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '')
  })).filter(x => x.title);
  return new Response(JSON.stringify({ source: 'USNI News', items }), { headers: cors });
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
  await env.HEADLINES.put(rk, String(n + 1), { expirationTtl: 3600 });
  const t = Date.now();
  await env.HEADLINES.put(`h:${t}:${Math.random().toString(36).slice(2, 8)}`, JSON.stringify({ text, t }), { expirationTtl: HEADLINE_TTL });
  return jres({ ok: true, expires: t + HEADLINE_TTL * 1000 }, 200, c.headers);
}
async function headlines(request, env, ctx) {
  const c = corsFor(request, { 'Cache-Control': 'public, max-age=60' });
  if (!c.ok) return jres({ error: 'Forbidden' }, 403, c.headers);
  if (!env.HEADLINES) return jres({ items: [] }, 200, c.headers);
  const cache = caches.default, key = new Request('https://headline-cache/v1');
  const hit = await cache.match(key);
  if (hit) return new Response(hit.body, { headers: c.headers });
  const list = await env.HEADLINES.list({ prefix: 'h:', limit: 50 });
  const items = (await Promise.all(list.keys.map(k => env.HEADLINES.get(k.name, 'json')))).filter(Boolean)
    .filter(x => Date.now() - x.t < HEADLINE_TTL * 1000).sort((a, b) => a.t - b.t);
  const body = JSON.stringify({ items });
  ctx.waitUntil(cache.put(key, new Response(body, { headers: { 'Cache-Control': 'public, max-age=60' } })));
  return new Response(body, { headers: c.headers });
}

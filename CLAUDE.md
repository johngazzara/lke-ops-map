# LKE Ops Map

Always-on (24/7 TV) map for NAES Lakehurst: radar, live aircraft, lightning, station weather, NWS alerts,
and highlighted base features. Replaces the org's older iframe dashboard (nawcadlkepmt/LKEWeather).

Live: https://johngazzara.github.io/lke-ops-map/ (GitHub Pages, `main` branch, root folder)

## Files
- `index.html`: the whole app (Leaflet 1.9.4 from unpkg, no build step). All settings are in the `CFG` block near the top of the script.
- `worker.js`: Cloudflare Worker `lke-ops` at https://lke-ops.johnmariogazzara.workers.dev
  - `/tiles/{z}/{x}/{y}.png?s=voyager`: CARTO basemap. The key is the Worker secret `CARTO_KEY`. **Never put the key in this repo.**
  - `/adsb?lat=&lon=&dist=`: aircraft from adsb.lol, then FreeFlightMap (secret `FREEFLIGHTMAP_KEY`, header X-API-Key, converted by `ffmToAc`), then flyitalyadsb (secret `FLYITALY_KEY`, header X-Api-Key, /v2 radius in km), then airplanes.live (needs a key it does not publish). adsb.fi paused (403s Cloudflare; test with `/adsb/status?fi=1`). avioadsb/OpenSky refuse Cloudflare. `/adsb/status` shows each feed. Last good answer kept 10 min in Worker memory. Browsers can't call these directly (CORS/network).
  - Only `https://johngazzara.github.io` (and `null` origin) may use it.
- `wrangler.toml` + `.github/workflows/deploy-worker.yml`: pushing a change to `worker.js` deploys it (secret `CLOUDFLARE_API_TOKEN`).
- `submit.html`: public page where anyone with the passcode posts a ticker headline → Worker `POST /submit` (secret `SUBMIT_CODE`, 140 chars, 6/hour per IP) → KV namespace `HEADLINES` (id in wrangler.toml), kept 24 h; the ticker reads `/headlines`. Photos: `POST /photo` (JPEG/PNG/WebP ≤ 900 KB, shrunk to 1280 px client-side, caption ≤ 80) → KV `p:<id>` with metadata, 24 h; TV lists `/photos` and shows `/photo/<id>` (Referer must be our site) as a slideshow that replaces the aircraft list while any exist.
- `messages.txt`: user's own ticker messages (one per line, `#` comment, `!` urgent; each expires `CFG.msgHours` = 24 h after the commit that added it, via the GitHub commits API). Mixed in after every `CFG.msgEvery` headlines (Worker `/news`: NAWCAD Lakehurst stories from navair.navy.mil taxonomy/term/376/feed (≤60 days) and NAWCAD from DVIDS rss/unit/3195 (≤21 days), tagged, then USNI News).
- `data/lakehurst.json`: OpenStreetMap extract (base perimeter relation 7457729, CR 539 roads, runways, control towers, rail = test tracks, jump-circle clearing). Built by `tools/osm_fetch.py` + `tools/osm_extract.py`.
- `.github/workflows/fetch-base-data.yml`: read-only, manual. Downloads the extract and prints it (gzip+base64) to the job log. Commit the result by hand.

## How the map draws the base
- OSM has no separate Lakehurst area, only Joint Base McGuire–Dix–Lakehurst. The page keeps the joint-base perimeter that is east of CR 539 (Pinehurst Rd / Whiting-New Egypt Rd) and north of `CFG.lakehurstSouthLat`, and closes the outline along the road.
- RALS = the runway nearest our building (OSM way 170671500, ref 12/30). Its mapped line stops ~1 km short, so it is extended to `CFG.ralsSE`.
- Test tracks = the 5 OSM rail ways within ~1.5 nm of the building. EMALS / Steam Cats / 355 are at the SE end of RALS (`CFG.places`).
- Detail labels (towers, buildings, tracks, jump circle) show only at zoom >= 13.
- NAVAIR South Box (no-fly box SW of RALS, corners from the user, `CFG.southBox`) is drawn red-dashed. The yellow Lakehurst outline
  drawn on the map is `lakehurstOutline` in data/lakehurst.json = the OSM-derived outline unioned with the box (shapely);
  then hand-trimmed per the user (Dec 2026): the strip/spike west of the box removed so the NW side follows the box's
  north edge, and a small spike near the front gate removed. The runtime OSM clipping is only a fallback. If the OSM extract is refreshed, redo both.

## Key places (lat, lon)
- Building 672 / map centre: 40.03200, -74.40106
- RALS Tower: 40.02347, -74.39376 (from the user). KNEL tower comes from OSM.
- Jump circle: 40.03653, -74.37089, r ≈ 610 m (from the OSM heath polygon)

## Gotchas
- Overpass API refuses requests from Cloudflare and GitHub runners; use the OSM main API (`/api/0.6/map`, max 50k nodes per box, so split boxes).
- GitHub Pages caches ~10 min; hard refresh (Ctrl+Shift+R) to see changes.
- RainViewer free tier: max zoom 7, 100 requests/min, so radar frames load gradually. IEM NEXRAD + CSS blur is the fallback.
- Blitzortung lightning is an unofficial community feed; fine for now, but a licensed feed is needed for official use.
- The app must survive running for days on a TV: keep marker/trail/strike counts bounded and avoid leaks.

## Testing
No test suite. Render with Playwright (headless Chromium), routing network calls to mock JSON, serve the repo with
`python3 -m http.server` so `data/lakehurst.json` loads, and screenshot both zoomed out and zoomed in to the base.

## Ideas not done yet
Auto-reload when a new version is published,
TFR/airspace overlay, NOTAMs (`CFG.notamUrl`). Building 562 needs coordinates from the user.

## Active testing (`/testing`)
submit.html "Testing" tab: passcode + toggles for JCTS1, JCTS3, JCTS4, JCTS5, RALS, Steam Cats, EMALS → Worker KV key `testing`
({sites, day}); it only counts on the New York day it was set. TVs poll every 60 s: active sites' lines turn thick red on a white casing and their labels red (`CFG.testColor`,
shown at every zoom), and a red "ACTIVE TESTING TODAY" banner with the sites sits at the top of the right panel (`#testBanner`). Not in the crawl.
Steam Cats (green, 2 lines) / EMALS (orange) track lines are `CFG.catLines`, traced by the user; zoom 15+ unless active.
RALS line is cut at `CFG.ralsCutLon` so it stops west of them.

## Lightning SOP (`CFG.sop`)
Strike within 5 nm of RALS Tower (`timerSite`) → "PAUSE TESTING" 30:00 countdown from the LAST such strike, then "CLEAR TO RESUME" for 5 min.
Site counters (separate from the timer): strikes within 0.3 nm of 672 / RALS (nearest site only), kept 3 days (`siteHours`), with "x ago". State in localStorage (`lkeops.sop`) so reloads keep it.
Blitzortung is unofficial and approximate: the timer is an aid, not the authority.

## Done for 24/7 use
TV lite mode (`LITE`): auto on Tizen/webOS/Xibo user agents, or `?tv=1` (`?tv=0` off). One radar frame, no CSS
filters/blur/shadows, CARTO dark tiles instead of the inverted filter, no wind grid, 15 s traffic poll (10 s in browsers), reload every 4 h. Worker shares one upstream aircraft call per ~8 s and backs off 30 s after a 429.
Sidebar can be hidden with the tab on the map's right edge (remembered per browser).
`KEEP` block: nightly reload 03:30, reload if aircraft and weather both stop updating for 15 min, reload if JS heap > 70%.
Controls/cursor auto-hide after 5 s idle; map returns to the 10 nm home view after 60 s; auto zoom-out to 20 nm for
lightning only (`CFG.autoZoom`). Default basemap is Satellite (Esri World Imagery). Tile layers use keepBuffer:1. Traffic requests cover only the visible map (`viewQuery`: centre snapped to 0.05°, radius in steps 10–100 nm); zooming/panning out of the last area refetches at once, zooming in waits for the next poll.

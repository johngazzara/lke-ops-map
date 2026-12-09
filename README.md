# LKE Ops Map

A single-page map for an always-on display. It shows live aircraft, radar, lightning, station weather and NWS alerts around NAES Lakehurst (KNEL).

- **Live site:** https://johngazzara.github.io/lke-ops-map/
- **Settings:** the `CFG` block near the top of the script in `index.html` (center, zoom, stations, API keys, proxy URLs).
- **`worker.js`:** Cloudflare Worker that serves the CARTO basemap (key kept as a Worker secret, never in this repo) and relays aircraft data.

Data: CARTO / OpenStreetMap basemap, RainViewer radar (IEM NEXRAD backup), adsb.fi / airplanes.live / adsb.lol, NWS Aviation Weather Center, api.weather.gov, Blitzortung.org.

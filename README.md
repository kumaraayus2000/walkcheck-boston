# Walkcheck Boston

**Paste the apartments you're choosing between and see, side by side, how many minutes each one is from a grocery store, pharmacy, laundromat, the T and more. Times are measured along real streets and paths, not as the crow flies.**

**Live: https://walkcheck-boston.onrender.com** · Repo: https://github.com/kumaraayus2000/walkcheck-boston · Built on [Overture Maps](https://overturemaps.org) release `2026-11-18.0`.

## Why this

Apartment hunting in Boston means comparing 3–4 listings in a weekend. Listing sites give you a "Walk Score" (one opaque number) or a straight-line radius. Neither answers what you actually ask: *"If I live here, how far is the nearest laundromat? Is the T 5 minutes away or 15?"* The Charles, the Pike and the rail yards make straight-line distance badly wrong here. A place 400 m away can be a 15-minute walk around a highway.

So Walkcheck answers one concrete question per need, for each apartment, with a route you can see. It doesn't give you a composite score you have to trust.

## How to use it

1. Type an apartment address (offline autocomplete over 242k Overture addresses), or click the map to drop a pin.
2. Add up to three apartments.
3. Pick your walking limit (5 / 10 / 15 min) and the things you care about.
4. The table shows the nearest of each, how many more are within your limit, and ★ marks the best apartment for each row. Click any cell to draw the walking route. The coloured lines on the map are every street you can reach from the selected apartment within your limit.
5. **What it's like to live there** describes each apartment's surroundings within a 10-minute walk: nightlife, places to eat, shops, family amenities, students, arts and green space, plus reported crime. It sums each one up in a few words ("Lively at night: expect noise", "Family-friendly").
6. "Copy link" shares the exact comparison (state is in the URL hash) with a roommate.

## How it works

```
Overture S3 (GeoParquet) ──DuckDB──▶ data/raw/*.parquet ──Python──▶ public/data/* ──▶ static site
   places, transportation,         scripts/01_download.py       scripts/02_build.py      Dijkstra in the browser
   addresses, base (infra, land_use)
```

- **Walking network** (`graph.bin.gz`, 2.1 MB; pre-gzipped because static hosts serve binaries uncompressed, inflated in the browser with `DecompressionStream`): Overture `transportation/segment` roads, footways, sidewalks, paths and steps. Motorways are dropped. Segments are split at their Overture `connectors` into a graph, curves are simplified to ~4 m, and only the largest connected component is kept. That leaves 199k nodes and 278k edges in a compact binary format.
- **Routing**: Dijkstra runs client-side from each apartment (≈10–15 ms for a 25-minute radius), at 4.8 km/h. No server and no routing API, so the site is free to host and never cold-starts.
- **Destinations** (`places.json`), each bucket from the Overture source that's actually reliable for it:
  - Grocery, pharmacy, laundromat, coffee, gym, corner store, restaurants come from `places`, using the taxonomy *plus* brand-name rules, because Overture tags many CVS stores as "shopping" and Trader Joe's as "specialty_foods_store". Closed places and confidence < 0.5 are excluded. Business-registry records ("… Inc", "… LLC", offices, wholesalers) are filtered out.
  - T / rail stations, bus stops and Bluebikes docks come from `base/infrastructure`. The places theme missed Savin Hill station entirely and put others kilometres away; infrastructure has every stop.
  - Parks come from `base/land_use` polygons. A park is reachable at its edge, not its centroid, so each park gets access points sampled every ~50 m along its boundary. Walking to the Fens is measured to the nearest gate, not the middle.
- **Addresses** (`addr/*.json`): 242k unique Overture addresses, sharded by street initial so the browser only fetches ≤150 KB (gzipped) when you start typing.
- **Neighbourhood character** (`hood.json`, 180 KB): Overture place categories are grouped into nightlife, dining, shops, family (plus `land_use` playgrounds), students and arts. A raw count like "23 bars" means nothing on its own, so `scripts/04_neighbourhood.py` samples 6,000 real Overture addresses, runs the same 10-minute walk from each, and ships the percentile tables. The app then says "higher than 87% of homes".
- **Reported crime** (`scripts/03_crime.py`, last 12 months, refreshed weekly by a GitHub Action):
  - Cambridge: the police portal gives block-level addresses ("2200 Massachusetts Ave"). I geocode them against our own Overture address table.
  - Somerville: census-block GEOIDs, located with Census TIGERweb block centroids.
  - Boston: exact coordinates from Analyze Boston, *once its portal is back*. It was down for an OpenGov outage on the day this was built. The weekly job picks Boston up automatically, and keeps a city's previous rows if its portal is down.
  - Brookline publishes no incident locations, so the app says so instead of guessing.
  - Only offences a resident would worry about are counted, as "against people" (assault, robbery, threats) and "property" (break-ins, car and bike theft, vandalism). Shoplifting, fraud, drugs, warrants and traffic are dropped because they measure retail or police activity, not what it's like to live there. A home is compared only with homes **in the same city**, because each city records crime differently.
- **City boundaries**: Overture `divisions` (`division_area` localities) decide which city's baseline applies.
- **Basemap**: OpenFreeMap vector tiles (free, no key). The comparison table works even if tiles fail to load.

## Trade-offs and cuts

- **Boston, Cambridge, Somerville and Brookline only.** One metro done carefully beats a planet done badly. The pipeline takes a bbox, so another city is a re-run, but the category rules were tuned by checking Boston results against local knowledge.
- **Static files instead of a backend.** About 2.7 MB on first load (gzipped network + places + app), cached after that. In exchange there's zero hosting cost, no cold starts on Render's free tier, and it keeps working on flaky connections once loaded.
- **No opening hours.** Overture doesn't have them reliably, so "is the pharmacy open at 10 pm?" is out of scope.
- **Walking time is distance ÷ pace.** Hills, crossings and wait times at lights are ignored. Times are rounded up.
- **Place data is imperfect.** I fixed what I could systematically (source choice per category, name rules, a registry-record filter). I kept a tiny hand-checked `data/overrides.json` for two records that no rule catches, and the footer tells users to verify. Some university buildings still count (e.g. a campus pool as a "gym").
- **Crime is reports, not risk.** Busy commercial streets get more reports because more people pass through, and there's no per-resident normalisation. The app says this right under the numbers. I chose percentiles within a city over a red/green "safety score", which would overclaim and stigmatise neighbourhoods.
- **No events feed.** Overture has no events data, and an events API would be the least Overture part of the product. The neighbourhood section answers the underlying question ("what's it like here at night?") from Overture places instead.
- **Cut:** transit *frequency* (MBTA GTFS would be a great second source), bike times, and a composite "score". I chose explicit per-need answers over a single opaque number.

## Run it

```bash
npm install
npm run dev            # http://localhost:5173
npm test               # graph, geocoder and ground-truth checks (e.g. nearest T to Savin Hill is Savin Hill)
```

Rebuild the data (≈2 min, ~90 MB download):

```bash
python3 -m venv .venv && .venv/bin/pip install duckdb shapely numpy scipy
.venv/bin/python scripts/01_download.py   # queries Overture's S3 GeoParquet with DuckDB, bbox-filtered
.venv/bin/python scripts/02_build.py      # walking graph, places, addresses -> public/data/
.venv/bin/python scripts/03_crime.py      # city police open data -> data/crime.csv
.venv/bin/python scripts/04_neighbourhood.py  # vibe + crime + percentile baselines -> public/data/hood.json
```

The generated `public/data/` is committed so deploys don't depend on S3. Raw parquet is git-ignored.

## Deploy

`render.yaml` is a Render Blueprint for a free static site: `npm ci && npm run build`, publish `dist/`.

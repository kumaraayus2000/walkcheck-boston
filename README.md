# Walkcheck Massachusetts

**Paste the apartments you're choosing between, anywhere in Massachusetts, and see side by side how many minutes each one is from a grocery store, pharmacy, laundromat, the T and more, plus what the neighbourhood is like. Times are measured along real streets and paths, not as the crow flies.**

**Live: https://walkcheck-boston.onrender.com** · Repo: https://github.com/kumaraayus2000/walkcheck-boston · Built on [Overture Maps](https://overturemaps.org) release `2026-11-18.0`.

## Why this

Apartment hunting means comparing 3–4 listings in a weekend. Listing sites give you a "Walk Score" (one opaque number) or a straight-line radius. Neither answers what you actually ask: *"If I live here, how far is the nearest laundromat? Is the train 5 minutes away or 15? Is it loud at night?"* Rivers, highways and rail yards make straight-line distance badly wrong. A place 400 m away can be a 15-minute walk around the Mass Pike.

So Walkcheck answers one concrete question per need, for each apartment, with a route you can see. It doesn't give you a composite score you have to trust.

## How to use it

1. Type an apartment address (offline autocomplete over 2.3 million Overture addresses in Massachusetts), or click the map to drop a pin. Drag any pin to fine-tune the spot, and everything recalculates.
2. Add up to three apartments. They can be in different towns.
3. Pick your walking limit (5 / 10 / 15 min) and the things you care about. On by default: grocery store, pharmacy, T / train station, laundromat, coffee, gym and park. You can also turn on bus stop, bike share dock, corner store, restaurants and **police station**.
4. The table shows the nearest of each, how many more are within your limit, and ★ marks the best apartment for each row. Click any cell to draw the walking route. The coloured lines on the map are every street you can reach within your limit. The "6/7 within 10 min" score counts everyday errands only; restaurants and the police station are shown but don't change it.
   - **Nearest police station** gives each apartment its nearest real station and the walk there: Fenway → Boston Police Headquarters (20 min), Inman Square → Somerville Police (13 min, closer than Cambridge's own HQ), Main St Northampton → Northampton Police (5 min). It pairs with the crime numbers below, and the filtering behind it is under [How it works](#how-it-works).
5. **What it's like to live there** covers the area within a 10-minute walk: nightlife, places to eat, shops, family amenities, students, arts, green space and reported crime. Each apartment gets a few words of summary ("Lively at night: expect noise", "Family-friendly").
6. "Copy link" shares the exact comparison (state lives in the URL hash) with a roommate.

## How it works

```
Overture S3 (GeoParquet) ─DuckDB─▶ data/raw ─Python─▶ public/data/t/<tile>.*  ─▶ static site, loads ≤4 tiles per apartment
  transportation, places,          01_download   02_build    addr/, towns.json        and runs Dijkstra in the browser
  addresses, base, divisions                     03_crime ─▶ data/crime.csv
  + FBI NIBRS, city police data                  04_neighbourhood ─▶ hood.json, c/<tile>.json
```

- **Walking network, tiled.** Overture `transportation/segment` (roads, footways, sidewalks, paths, steps; no motorways) is split at its `connectors` into a graph of 5.1M nodes, with curves simplified to about 4 m. All 43 real components are kept (Nantucket and Martha's Vineyard are their own islands); 8k tiny fragments are dropped. It's cut into 1,069 tiles of 0.08° × 0.06° (about 6.6 × 6.7 km), 52 MB in total. A 25-minute walk is ≤2 km, so an apartment needs at most a 2×2 block of tiles, about 1–2 MB. Node ids are `tile << 20 | index`, so edges that cross tile borders stitch back together in the browser.
- **Routing.** Dijkstra runs client-side (about 10–20 ms for a 25-minute radius) at 4.8 km/h. There's no server and no routing API, so hosting is free and never cold-starts.
- **Destinations,** each category taken from the Overture source that's actually reliable for it:
  - **Grocery, pharmacy, laundromat, coffee, gym, corner store, restaurants** come from `places`, using the taxonomy *plus* brand rules (Overture tags many CVS stores as "shopping" and Trader Joe's as "specialty_foods_store"). Business-registry records ("… Inc", "… LLC", offices, wholesalers) are filtered out.
  - **Train / T stations, bus stops and bike share** come from `base/infrastructure`. The places theme had no Savin Hill station at all and put others kilometres away.
  - **Parks** come from `base/land_use` polygons and are reached at their nearest edge, not their centre.
  - **Police stations** (optional, off by default) come from `places`, kept only when the name says police, trooper or barracks. The category also holds the police academy, unions, evidence depots, sheriff's offices, hotlines and a fictional TV town's department, so those are dropped. Campus and hospital police are dropped too, because they serve their institution, not the neighbourhood. Like restaurants, they're shown but not counted in the "within 10 min" score.
- **Addresses**: 2.3M unique Massachusetts addresses, sharded by the first two letters of the street name. "N Main St" also checks the "North…" shard. Equally good matches are sorted by distance from the map, because "12 Main St" exists in 200 towns.
- **Towns and counties**: Overture `divisions`. Each network node stores its town, which decides which baselines and crime figures apply.
- **Neighbourhood character**: place categories grouped into nightlife, dining, shops, family (plus `land_use` playgrounds), students and arts. A count like "23 bars" means nothing alone, so `04_neighbourhood.py` samples ~26,000 real Overture addresses, runs the same 10-minute walk from each, and ships percentile tables. **The 45 biggest towns are compared with themselves, and smaller towns with their county.** Comparing a Cambridge flat with Middlesex suburbs would rank it "top 1%" at everything, which is useless when you're choosing between two Cambridge flats.
- **Reported crime**, two levels:
  - **Whole town:** FBI NIBRS 2025 incident data for every Massachusetts police department, as offences per 1,000 residents, ranked against the 272 towns that reported a full year. Towns that reported fewer than 11 months (Worcester reported 9 in 2025) are shown as incomplete, not ranked.
  - **Within a 10-minute walk,** only where cities publish incident locations, for the last 12 months:
    - Cambridge: block addresses, geocoded with our own Overture address index.
    - Somerville: census-block GEOIDs, located via Census TIGERweb.
    - Boston: exact points from Analyze Boston, *once its portal is back*. It was down for an OpenGov outage when this was built.
  - Both levels count the same things: "against people" (assault, robbery, threats) and "property" (break-ins, car and bike theft, vandalism). Shoplifting, fraud, drugs and traffic are dropped because they measure retail or police activity, not living there.
  - A GitHub Action refreshes the walk-level data weekly, working only from committed files (no Overture download). If a portal is down, that city keeps last week's rows.
- **Basemap**: OpenFreeMap vector tiles (free, no key). The comparison table still works if the basemap fails.

## Trade-offs and cuts

- **Statewide, but tuned where it was checked.** Every town gets routing, places, neighbourhood and town crime. The category rules were refined against places I could verify (Boston, Cambridge, Worcester, Springfield, Northampton). `npm test` pins ground truth such as nearest stations, towns of known points and "nothing within 25 min" in rural Berkshire County. Rural results are correct but usually honest blanks: this is a walking tool.
- **Static files instead of a backend.** The repo carries about 135 MB of generated data, but each apartment only downloads its 1–4 tiles. In exchange there's zero hosting cost, no cold starts, and a CDN serves everything.
- **Crime is reports, not risk.** Busy downtowns get more reports because more people pass through than live there. Tourist towns (Nantucket, Provincetown) look high because summer visitors aren't counted as residents. The app says this under the numbers. I chose percentiles over a red/green "safety score", which would overclaim and stigmatise neighbourhoods.
- **No events feed.** Overture has no events data, and an events API would be the least Overture part of the product. The neighbourhood section answers the underlying question ("what's it like here at night?") from Overture places.
- **No opening hours** (not reliable in Overture), and **walking time is distance ÷ pace**: hills, crossings and waits at lights are ignored. Times are rounded up.
- **Place data is imperfect.** A station point sitting on a platform can snap to the service road behind it (Worcester Union Station reads about 15 min where reality is about 12). Some university buildings count as gyms. A tiny hand-checked `data/overrides.json` holds what no rule catches, and the footer tells users to verify.
- **Cut:** transit *frequency* (MBTA GTFS would be a great second source), bike times, and a composite score.

## Run it

```bash
npm install
npm run dev            # http://localhost:5173
npm test               # tile stitching, geocoder, ground truth (Savin Hill, Worcester, Springfield stations; nearest police
                       # station to Union Square is Somerville Police and no academy/union/sheriff anywhere; towns; rural blanks)
```

Rebuild the data (about 5 min, about 900 MB download, about 3 GB RAM):

```bash
python3 -m venv .venv && .venv/bin/pip install duckdb==2.0.1 shapely numpy scipy
.venv/bin/python scripts/01_download.py        # Overture GeoParquet for Massachusetts via DuckDB + FBI NIBRS
.venv/bin/python scripts/02_build.py           # tiles, places, addresses, towns -> public/data/
.venv/bin/python scripts/03_crime.py           # city police open data -> data/crime.csv
.venv/bin/python scripts/04_neighbourhood.py   # baselines, town rates, walk-level crime -> hood.json, c/
```

`public/data/` is committed so deploys don't depend on S3. Raw downloads are git-ignored.

## Deploy

`render.yaml` is a Render Blueprint for a free static site: `npm ci && npm run build`, publish `dist/`.

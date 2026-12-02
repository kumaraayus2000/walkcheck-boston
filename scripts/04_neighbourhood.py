"""Neighbourhood character + crime for the whole state, with the baselines that make the numbers mean something.

A raw count ("14 bars nearby") means nothing alone, so every number the app shows is a percentile:
  vibe        vs. sampled Overture homes in the same TOWN for the ~40 biggest towns, else the same COUNTY
              (a Cambridge flat vs. Middlesex suburbs would be "top 1%" at everything; Boston vs. the Berkshires likewise)
  walk crime  vs. sampled homes in the same CITY (only cities that publish incident locations)
  town crime  FBI NIBRS 2025 offences per 1,000 residents, vs. every Massachusetts town that reported a full year

Inputs:  public/data/t/* (02_build.py), data/crime.csv (03_crime.py), data/raw/nibrs/ (FBI CDE, full mode),
         data/raw/address.parquet (full mode, to sample homes)
Outputs: public/data/hood.json, public/data/c/<tile>.json (walk-level crime points),
         data/baseline_homes.json and data/town_crime.json (committed, so --crime-only can run in CI)

Run:  .venv/bin/python scripts/04_neighbourhood.py               full rebuild (~10 min)
      .venv/bin/python scripts/04_neighbourhood.py --crime-only  refresh walk-level crime only (CI, weekly)
"""
import collections, csv, glob, json, os, random, re, shutil, sys, time
import numpy as np
from tilegraph import TileGraph, load_tile_json, ROOT, DATA

CRIME_ONLY = "--crime-only" in sys.argv
RADIUS_M = 800                # 10 minutes at 80 m/min
PER_COUNTY, PER_CITY, PER_TOWN = 600, 900, 400
BIG_TOWN_SAMPLES = 1500   # towns with at least this many of the 400k sampled addresses get their own baseline
KINDS = ["person", "property"]
T0 = time.time()
random.seed(7)


def log(*a):
    print(f"[{time.time() - T0:5.0f}s]", *a, flush=True)


def quantiles(vals):
    return [float(x) for x in np.percentile(vals, list(range(0, 101, 5)))] if len(vals) >= 50 else None


tg = TileGraph()
meta = json.load(open(os.path.join(DATA, "meta.json")))
towns = json.load(open(os.path.join(DATA, "towns.json")))   # [[name, county], ...] indexed by node town id
VG = meta["vibe_groups"]
log("graph:", tg.n, "nodes")

# ---------------------------------------------------------------- walk-level crime points
crime_meta = json.load(open(os.path.join(ROOT, "data", "crime_meta.json")))
rows = list(csv.DictReader(open(os.path.join(ROOT, "data", "crime.csv"))))
ci, _ = tg.snap([float(r["lon"]) for r in rows], [float(r["lat"]) for r in rows], 200)
crime_at = collections.defaultdict(list)          # node index -> [kind]
by_tile = collections.defaultdict(list)
crime_cities = sorted({r["city"] for r in rows})
for r, i in zip(rows, ci):
    if i < 0:
        continue
    k = KINDS.index(r["kind"])
    crime_at[int(i)].append(k)
    g = int(tg.gid[i])
    by_tile[g >> 20] += [k, g]
shutil.rmtree(os.path.join(DATA, "c"), ignore_errors=True)
os.makedirs(os.path.join(DATA, "c"))
for t, flat in by_tile.items():
    json.dump(flat, open(os.path.join(DATA, "c", f"{t}.json"), "w"), separators=(",", ":"))
log("walk-level crime:", {c: sum(1 for r in rows if r["city"] == c) for c in crime_cities}, "in", len(by_tile), "tiles")

town_name = lambda i: towns[i][0] if i < len(towns) else None
town_county = lambda i: towns[i][1] if i < len(towns) else None

# ---------------------------------------------------------------- sample homes (full mode) or reuse
homes_path = os.path.join(ROOT, "data", "baseline_homes.json")
if CRIME_ONLY:
    homes = json.load(open(homes_path))
else:
    import duckdb
    c = duckdb.connect(); c.sql("LOAD spatial;")
    pts = c.sql(f"""SELECT ST_X(geometry), ST_Y(geometry) FROM '{ROOT}/data/raw/address.parquet'
                    WHERE address_levels[1].value = 'MA' USING SAMPLE 400000 (reservoir, 7)""").fetchall()
    idx, _ = tg.snap([p[0] for p in pts], [p[1] for p in pts], 300)
    by_county, by_city = collections.defaultdict(list), collections.defaultdict(list)
    for i in idx:
        if i < 0:
            continue
        t = int(tg.town[i])
        if t >= len(towns):
            continue
        by_county[town_county(t)].append(int(tg.gid[i]))
        by_city[town_name(t)].append(int(tg.gid[i]))
    homes = {"county": {k: random.sample(v, min(PER_COUNTY, len(v))) for k, v in by_county.items() if k},
             # big towns are compared with themselves: Cambridge vs. Middlesex suburbs would be "top 1%" at everything
             "town": {k: random.sample(v, PER_TOWN) for k, v in by_city.items() if len(v) >= BIG_TOWN_SAMPLES},
             # every city that has (or may get) walk-level crime data
             "city": {k: random.sample(by_city[k], min(PER_CITY, len(by_city[k])))
                      for k in ["Boston", "Cambridge", "Somerville"]}}
    json.dump(homes, open(homes_path, "w"), separators=(",", ":"))
    log("sampled homes:", {k: len(v) for k, v in homes["county"].items()})

# ---------------------------------------------------------------- per-node vibe/parks (full mode)
hood_path = os.path.join(DATA, "hood.json")
if CRIME_ONLY:
    hood = json.load(open(hood_path))
else:
    vibe_at = collections.defaultdict(list)
    park_at = collections.defaultdict(set)
    for t in meta["tiles"]:
        tj = load_tile_json(t)
        v = tj["vibe"]
        if v:
            ix = tg.index(np.array(v[1::2], dtype=np.int64))
            for g, i in zip(v[0::2], ix):
                vibe_at[int(i)].append(g)
        for p in tj["places"]:
            if p[0] == "park":
                park_at[int(tg.index(p[4]))].add(p[7])
    log("vibe indexed")

    samples = collections.defaultdict(lambda: collections.defaultdict(list))
    groups = [("county:" + k, v) for k, v in homes["county"].items()] + [("town:" + k, v) for k, v in homes["town"].items()]
    for county, gids in groups:
        for i in tg.index(np.array(gids, dtype=np.int64)):
            counts = [0] * len(VG); parks = set()
            for u in tg.reach(int(i), RADIUS_M):
                for g in vibe_at.get(u, ()):
                    counts[g] += 1
                parks |= park_at.get(u, set())
            for g, n in zip(VG, counts):
                samples[county][g].append(n)
            samples[county]["parks"].append(len(parks))
        log("vibe baseline:", county, len(gids))
    hood = {"base": {"vibe": {k: {g: quantiles(v) for g, v in d.items()} for k, d in samples.items()}}}

# ---------------------------------------------------------------- city walk-crime baselines
crime_base = {}
for city in crime_cities:
    gids = homes["city"].get(city, [])
    vals = [[], []]
    for i in tg.index(np.array(gids, dtype=np.int64)):
        cc = [0, 0]
        for u in tg.reach(int(i), RADIUS_M):
            for k in crime_at.get(u, ()):
                cc[k] += 1
        vals[0].append(cc[0]); vals[1].append(cc[1])
    if len(gids) >= 50:
        crime_base[city] = {k: quantiles(v) for k, v in zip(KINDS, vals)}
    log("crime baseline:", city, len(gids), "homes")

# ---------------------------------------------------------------- FBI NIBRS town rates (full mode)
town_path = os.path.join(ROOT, "data", "town_crime.json")
nibrs_dir = os.path.join(ROOT, "data", "raw", "nibrs")
if not CRIME_ONLY and os.path.exists(os.path.join(nibrs_dir, "agencies.csv")):
    import duckdb
    c = duckdb.connect()
    for t in ["agencies", "NIBRS_incident", "NIBRS_OFFENSE", "NIBRS_OFFENSE_TYPE", "NIBRS_month"]:
        c.sql(f"CREATE VIEW {t} AS SELECT * FROM read_csv('{nibrs_dir}/{t}.csv', all_varchar=true)")
    # same definitions as the walk-level layer: robbery counts as a crime against a person;
    # shoplifting, fraud, drugs etc. are excluded
    q = c.sql("""
        WITH off AS (
          SELECT i.agency_id,
                 CASE WHEN (t.crime_against = 'Person' AND o.offense_code <> '09C') OR o.offense_code = '120' THEN 'person'
                      WHEN o.offense_code IN ('220','23A','23B','23D','23E','23F','23G','23H','240','290','200') THEN 'property'
                 END AS kind
          FROM NIBRS_OFFENSE o JOIN NIBRS_incident i USING (incident_id)
          JOIN NIBRS_OFFENSE_TYPE t USING (offense_code)),
        months AS (SELECT agency_id, count(DISTINCT month_num) AS nm FROM NIBRS_month GROUP BY 1)
        SELECT a.pub_agency_name, try_cast(a.population AS INT), coalesce(m.nm, 0),
               count(*) FILTER (WHERE kind = 'person'), count(*) FILTER (WHERE kind = 'property')
        FROM agencies a LEFT JOIN months m USING (agency_id) LEFT JOIN off USING (agency_id)
        WHERE a.agency_type_name = 'City'
        GROUP BY 1, 2, 3
    """).fetchall()
    data_year = c.sql("SELECT max(data_year) FROM agencies").fetchall()[0][0]

    def key(name):
        n = name.lower().replace("borough", "boro").replace("town of ", "").replace(" town", "")
        return re.sub(r"[^a-z]", "", n)

    town_keys = {key(t[0]): t[0] for t in towns}
    rates, unmatched = {}, []
    for name, pop, nm, person, prop in q:
        overture = town_keys.get(key(name))
        if not overture:
            unmatched.append(name); continue
        if not pop or pop < 1000:
            continue
        ok = nm >= 11                       # incomplete years (e.g. Worcester 2025: 9 months) aren't comparable
        f = 12 / nm if nm else 0
        rates[overture] = {"pop": pop, "months": nm, "ok": ok,
                           "person": round(person * f / pop * 1000, 2), "property": round(prop * f / pop * 1000, 2)}
    good = [r for r in rates.values() if r["ok"]]
    for r in rates.values():
        for k in KINDS:
            r["pct_" + k] = round(100 * sum(1 for g in good if g[k] < r[k]) / len(good)) if r["ok"] else None
    json.dump({"year": int(data_year), "source": "FBI Crime Data Explorer, NIBRS incident data for Massachusetts",
               "towns_with_full_year": len(good), "towns": rates}, open(town_path, "w"), indent=0, sort_keys=True)
    log(f"town crime: {len(good)} towns with a full year, {len(rates) - len(good)} incomplete, unmatched {unmatched}")
town_crime = json.load(open(town_path))

hood.update({
    "radius_m": RADIUS_M,
    "vibe_groups": VG,
    "crime_kinds": KINDS,
    "crime_tiles": sorted(by_tile),
    "crime_meta": crime_meta,
    "town_crime": town_crime,
})
hood["base"]["crime"] = crime_base
json.dump(hood, open(hood_path, "w"), separators=(",", ":"))
log("hood.json", os.path.getsize(hood_path) // 1024, "KB")

"""Neighbourhood "vibe" and reported-crime layers, plus the baselines that make them meaningful.

A raw count ("14 bars nearby") means nothing on its own, so every number the app shows is turned
into a percentile against ~thousands of real homes: we sample Overture addresses, run the same
10-minute walk from each, and store the distribution. Vibe is compared across the whole area;
crime is compared only with homes in the same city, because each city records crime differently.

Inputs:  public/data/graph.bin.gz, public/data/places.json (from 02_build.py),
         data/raw/place.parquet, data/raw/address.parquet, data/raw/division_area.parquet,
         data/crime.csv (from 03_crime.py)
Output:  public/data/hood.json
Run:     .venv/bin/python scripts/04_neighbourhood.py
"""
import csv, gzip, json, math, os, random, re, struct, collections
import duckdb, numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import dijkstra
from scipy.spatial import cKDTree
from shapely import wkb
from shapely.geometry import Point, mapping

ROOT = os.path.join(os.path.dirname(__file__), "..")
RAW = os.path.join(ROOT, "data", "raw")
OUT = os.path.join(ROOT, "public", "data")
RADIUS_M = 800            # 10 minutes at 80 m/min
SAMPLES_PER_CITY = 1500
CITIES = ["Boston", "Cambridge", "Somerville", "Brookline"]
random.seed(7)

# ---------------------------------------------------------------- graph
with gzip.open(os.path.join(OUT, "graph.bin.gz")) as f:
    buf = f.read()
n, m = struct.unpack_from("<II", buf, 0)
p = 8
lon = np.frombuffer(buf, "<i4", n, p) / 1e6; p += 4 * n
lat = np.frombuffer(buf, "<i4", n, p) / 1e6; p += 4 * n
eu = np.frombuffer(buf, "<u4", m, p); p += 4 * m
ev = np.frombuffer(buf, "<u4", m, p); p += 4 * m
ew = np.frombuffer(buf, "<u2", m, p) / 10
G = csr_matrix((np.concatenate([ew, ew]), (np.concatenate([eu, ev]), np.concatenate([ev, eu]))), shape=(n, n))
MLON = 111320 * math.cos(math.radians(42.35)); MLAT = 111320
tree = cKDTree(np.column_stack([lon * MLON, lat * MLAT]))


def snap(lons, lats, max_d):
    d, i = tree.query(np.column_stack([np.asarray(lons) * MLON, np.asarray(lats) * MLAT]))
    return [int(x) if dd <= max_d else -1 for x, dd in zip(i, d)], d


c = duckdb.connect()
c.sql("LOAD spatial; SET geometry_always_xy = true;")

# ---------------------------------------------------------------- city boundaries (Overture divisions)
city_geom = {}
for name, g in c.sql(f"""SELECT name, ST_AsWKB(geometry) FROM '{RAW}/division_area.parquet'
                         WHERE subtype='locality' AND class='land' AND name IN {tuple(CITIES)}""").fetchall():
    city_geom[name] = wkb.loads(bytes(g))
assert set(city_geom) == set(CITIES), city_geom.keys()


def city_of(x, y):
    pt = Point(x, y)
    for k, g in city_geom.items():
        if g.contains(pt):
            return k
    return None


# ---------------------------------------------------------------- vibe groups (Overture places)
VIBE = {
    "nightlife": {"bar", "pub", "cocktail_bar", "sports_bar", "lounge", "dance_club", "music_venue",
                  "brewery", "comedy_club", "wine_bar", "beer_bar", "karaoke"},
    "family": {"elementary_school", "preschool", "day_care_preschool", "child_care_and_day_care",
               "middle_school", "pediatric_clinic", "childrens_museum"},
    "students": {"college_university", "campus_building"},
    "arts": {"museum", "art_gallery", "performing_arts_venue", "theatre_venue", "movie_theater"},
    "dining": {"restaurant", "casual_eatery", "cafe", "coffee_shop", "bakery"},
    "shops": {"shopping"},   # top of the hierarchy: any retail
}
vibe_rows = []
for hier, lo, la in c.sql(f"""
    SELECT taxonomy.hierarchy, ST_X(geometry), ST_Y(geometry) FROM '{RAW}/place.parquet'
    WHERE coalesce(operating_status, 'open') = 'open' AND confidence >= 0.5 AND name IS NOT NULL
""").fetchall():
    h = set(hier or [])
    for g, cats in VIBE.items():
        if h & cats:
            vibe_rows.append((g, lo, la))
            break
# playgrounds come from land_use (far more complete than places)
for lo, la in c.sql(f"""SELECT ST_X(ST_PointOnSurface(geometry)), ST_Y(ST_PointOnSurface(geometry))
                        FROM '{RAW}/land_use_park.parquet' WHERE class = 'playground'""").fetchall():
    vibe_rows.append(("family", lo, la))
nodes, _ = snap([r[1] for r in vibe_rows], [r[2] for r in vibe_rows], 150)
VG = list(VIBE)
vibe = [(VG.index(r[0]), nd) for r, nd in zip(vibe_rows, nodes) if nd >= 0]
print("vibe points:", collections.Counter(VG[g] for g, _ in vibe))

# green space: parks reachable (from 02_build output, grouped by park id)
places = json.load(open(os.path.join(OUT, "places.json")))
park_nodes = [(r[7], r[4]) for r in places if r[0] == "park"]

# ---------------------------------------------------------------- crime
crime_meta = json.load(open(os.path.join(ROOT, "data", "crime_meta.json")))
crime_rows = list(csv.DictReader(open(os.path.join(ROOT, "data", "crime.csv"))))
KINDS = ["person", "property"]
cn, cd = snap([float(r["lon"]) for r in crime_rows], [float(r["lat"]) for r in crime_rows], 200)
crime = collections.defaultdict(list)  # city -> [(kind, node)]
for r, nd in zip(crime_rows, cn):
    if nd >= 0:
        crime[r["city"]].append((KINDS.index(r["kind"]), nd))
print("crime points:", {k: len(v) for k, v in crime.items()})

# ---------------------------------------------------------------- baselines from sampled homes
addr = c.sql(f"""SELECT ST_X(geometry), ST_Y(geometry) FROM '{RAW}/address.parquet'
                 USING SAMPLE 60000 (reservoir, 7)""").fetchall()
by_city = collections.defaultdict(list)
for x, y in addr:
    k = city_of(x, y)
    if k:
        by_city[k].append((x, y))
vibe_node = collections.defaultdict(list)
for g, nd in vibe:
    vibe_node[nd].append(g)
park_by_node = collections.defaultdict(set)
for gid, nd in park_nodes:
    park_by_node[nd].add(gid)
crime_node = {k: collections.defaultdict(list) for k in crime}
for k, lst in crime.items():
    for kind, nd in lst:
        crime_node[k][nd].append(kind)

samples = collections.defaultdict(list)  # (city, metric) -> values
for city in CITIES:
    pts = random.sample(by_city[city], min(SAMPLES_PER_CITY, len(by_city[city])))
    src, _ = snap([p[0] for p in pts], [p[1] for p in pts], 300)
    src = [s for s in src if s >= 0]
    print(f"baseline {city}: {len(src)} homes")
    for i in range(0, len(src), 150):
        D = dijkstra(G, directed=False, indices=src[i:i + 150], limit=RADIUS_M)
        for row in D:
            reach = np.nonzero(np.isfinite(row))[0]
            vc = [0] * len(VG); parks = set(); cc = [0, 0]
            for nd in reach:
                for g in vibe_node.get(nd, ()):
                    vc[g] += 1
                parks |= park_by_node.get(nd, set())
                if city in crime_node:
                    for kind in crime_node[city].get(nd, ()):
                        cc[kind] += 1
            for g, v in zip(VG, vc):
                samples[("all", g)].append(v)
            samples[("all", "parks")].append(len(parks))
            if city in crime_node:
                samples[(city, "person")].append(cc[0])
                samples[(city, "property")].append(cc[1])


def quantiles(vals):
    return [float(x) for x in np.percentile(vals, list(range(0, 101, 5)))]


base = {"vibe": {g: quantiles(samples[("all", g)]) for g in VG + ["parks"]},
        "crime": {city: {k: quantiles(samples[(city, k)]) for k in KINDS} for city in crime}}

# ---------------------------------------------------------------- write
def simple(g):
    return mapping(g.simplify(0.0005))["coordinates"]


hood = {
    "radius_m": RADIUS_M,
    "vibe_groups": VG,
    "vibe": [x for gv in vibe for x in gv],          # flat [group, node, group, node, ...]
    "crime_kinds": KINDS,
    "crime": {k: [x for kv in v for x in kv] for k, v in crime.items()},
    "crime_meta": crime_meta,
    "base": base,
    "cities": {k: {"type": g.geom_type, "coordinates": simple(g)} for k, g in city_geom.items()},
}
path = os.path.join(OUT, "hood.json")
json.dump(hood, open(path, "w"), separators=(",", ":"))
print("hood.json", os.path.getsize(path) // 1024, "KB")
for k, v in base["vibe"].items():
    print(f"  {k:10s} median {v[10]:.0f}  p90 {v[18]:.0f}")
for city, d in base["crime"].items():
    print(f"  {city}: person median {d['person'][10]:.0f} p90 {d['person'][18]:.0f} | property median {d['property'][10]:.0f} p90 {d['property'][18]:.0f}")

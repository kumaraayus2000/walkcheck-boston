"""Turn the raw Overture slices into the small static files the web app loads.

Outputs (public/data/):
  graph.bin.gz    walking network (gzipped): nodes (int32 lon/lat * 1e6) + edges (uint32 u, v, uint16 decimetres)
  places.json     everyday essentials, bucketed, de-duplicated, snapped to graph nodes
  addr/<x>.json   address index sharded by first letter of the street name
  meta.json       release, bbox, counts

Run:  .venv/bin/python scripts/02_build.py
"""
import gzip, json, math, os, re, struct, collections
import duckdb, numpy as np
from shapely import wkb
from shapely.geometry import LineString
from scipy.spatial import cKDTree

ROOT = os.path.join(os.path.dirname(__file__), "..")
RAW = os.path.join(ROOT, "data", "raw")
OUT = os.path.join(ROOT, "public", "data")
os.makedirs(os.path.join(OUT, "addr"), exist_ok=True)
RELEASE = "2026-11-18.0"

c = duckdb.connect()
c.sql("LOAD spatial; SET geometry_always_xy = true;")

LAT0 = 42.35
M_PER_DEG_LAT = 111_320.0
M_PER_DEG_LON = 111_320.0 * math.cos(math.radians(LAT0))


def to_xy(lon, lat):
    return (np.asarray(lon) * M_PER_DEG_LON, np.asarray(lat) * M_PER_DEG_LAT)


# ---------------------------------------------------------------- walking graph
# Pedestrians can't use motorways; everything else (incl. footways, steps, sidewalks) stays.
WALK_EXCLUDE = ("motorway",)
rows = c.sql(f"""
    SELECT id, class, connectors, ST_AsWKB(geometry) AS g
    FROM '{RAW}/segment.parquet'
    WHERE subtype = 'road' AND class NOT IN {WALK_EXCLUDE + ('__',)}
""").fetchall()
print("walkable segments:", len(rows))

node_index = {}      # key -> node id
node_lon, node_lat = [], []
edges = []           # (u, v, metres)


def node_for(key, lon, lat):
    nid = node_index.get(key)
    if nid is None:
        nid = len(node_lon)
        node_index[key] = nid
        node_lon.append(lon); node_lat.append(lat)
    return nid


def hav(lon1, lat1, lon2, lat2):
    dx = (lon2 - lon1) * M_PER_DEG_LON
    dy = (lat2 - lat1) * M_PER_DEG_LAT
    return math.hypot(dx, dy)


SIMPLIFY_DEG = 0.00004  # ~4 m: keeps curves recognisable, drops most vertices
for seg_id, cls, conns, g in rows:
    line = wkb.loads(bytes(g))
    if line.geom_type != "LineString" or line.length == 0:
        continue
    coords = list(line.coords)
    # cumulative length in metres along the segment
    cum = [0.0]
    for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
        cum.append(cum[-1] + hav(x1, y1, x2, y2))
    total = cum[-1]
    if total == 0:
        continue
    conns = sorted(conns or [], key=lambda k: k["at"])
    if len(conns) < 2:
        continue

    def point_at(frac):
        d = frac * total
        for i in range(1, len(cum)):
            if cum[i] >= d:
                t = 0 if cum[i] == cum[i - 1] else (d - cum[i - 1]) / (cum[i] - cum[i - 1])
                (x1, y1), (x2, y2) = coords[i - 1], coords[i]
                return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))
        return coords[-1]

    for a, b in zip(conns, conns[1:]):
        fa, fb = a["at"], b["at"]
        if fb <= fa:
            continue
        pa, pb = point_at(fa), point_at(fb)
        inner = [coords[i] for i in range(len(coords)) if fa * total < cum[i] < fb * total]
        piece = LineString([pa] + inner + [pb]).simplify(SIMPLIFY_DEG, preserve_topology=False)
        pts = list(piece.coords)
        ua = node_for(("c", a["connector_id"]), *pa)
        prev = ua
        for k, (x, y) in enumerate(pts[1:-1]):
            mid = node_for(("v", seg_id, fa, k), x, y)
            edges.append((prev, mid, hav(*pts[k], x, y)))
            prev = mid
        ub = node_for(("c", b["connector_id"]), *pb)
        edges.append((prev, ub, hav(*pts[-2], *pb)))

print("raw nodes:", len(node_lon), "edges:", len(edges))

# keep the largest connected component (drops islands, disconnected private paths)
parent = list(range(len(node_lon)))


def find(x):
    while parent[x] != x:
        parent[x] = parent[parent[x]]
        x = parent[x]
    return x


for u, v, _ in edges:
    ru, rv = find(u), find(v)
    if ru != rv:
        parent[ru] = rv
roots = collections.Counter(find(i) for i in range(len(node_lon)))
main = roots.most_common(1)[0][0]
keep = np.array([find(i) == main for i in range(len(node_lon))])
remap = -np.ones(len(node_lon), dtype=np.int64)
remap[keep] = np.arange(keep.sum())
lon = np.array(node_lon)[keep]
lat = np.array(node_lat)[keep]
E = [(int(remap[u]), int(remap[v]), w) for u, v, w in edges if keep[u] and u != v]
print("main component nodes:", len(lon), "edges:", len(E))

# gzip ourselves: hosts (incl. Render static) compress JSON on the fly but serve binaries raw.
# The browser inflates it with DecompressionStream.
with gzip.open(os.path.join(OUT, "graph.bin.gz"), "wb", compresslevel=9) as f:
    f.write(struct.pack("<II", len(lon), len(E)))
    f.write(np.round(lon * 1e6).astype("<i4").tobytes())
    f.write(np.round(lat * 1e6).astype("<i4").tobytes())
    ea = np.array([(u, v) for u, v, _ in E], dtype="<u4")
    f.write(ea[:, 0].tobytes()); f.write(ea[:, 1].tobytes())
    f.write(np.clip(np.round(np.array([w for *_, w in E]) * 10), 1, 65535).astype("<u2").tobytes())

tree = cKDTree(np.column_stack(to_xy(lon, lat)))

# ---------------------------------------------------------------- places
# Overture categories are noisy (many CVS stores are tagged "shopping", Trader Joe's is a
# "specialty_foods_store"), so each bucket = taxonomy match OR a known-brand name match.
BUCKETS = {
    "grocery":    (["grocery_store", "supermarket", "asian_grocery_store", "international_grocery_store",
                    "organic_grocery_store", "kosher_grocery_store", "mexican_grocery_store"],
                   r"^(whole foods market|trader joe'?s|star market|stop & shop|shaw'?s|roche bros\.?|market basket|wegmans|h ?mart|aldi|target|target grocery)$"),
    "pharmacy":   (["pharmacy", "pharmacy_and_drug_store", "drugstore"],
                   r"^(cvs|cvs pharmacy|walgreens|walgreens pharmacy|rite aid)$"),
    "laundry":    (["laundromat", "laundry_service"], r"laundromat|laundry"),
    "coffee":     (["coffee_shop", "cafe"], r"^(dunkin'?( donuts)?|starbucks.*)$"),
    "gym":        (["gym", "fitness_studio", "boxing_gym", "rock_climbing_gym"], r"^(planet fitness|ymca.*|blink fitness)$"),
    "convenience": (["convenience_store"], None),
    "food":       (["restaurant", "casual_eatery", "fast_food_restaurant", "pizza_restaurant", "sandwich_shop"], None),
}
# never let a brand-name rule pull these in (ATMs, florists, money transfer counters inside stores…)
NAME_RULE_BLOCK = {"atm", "money_transfer_service", "florist", "shipping_or_delivery_service",
                   "corporate_or_business_office", "ev_charging_station", "employment_agency",
                   "education", "school", "audio_visual_equipment_store", "business_consulting",
                   "real_estate_agent", "parking", "dry_cleaning"}
OVERRIDES = json.load(open(os.path.join(ROOT, "data", "overrides.json")))
DROP = set(OVERRIDES["drop_names"])
# Overture places include business-registry records (legal entities) and offices that aren't
# storefronts a resident would walk to: "Tjs Family Inc", "Skb Wholesale", "Trader Joe's HQ".
NOT_A_STOREFRONT = re.compile(
    r"(\b(inc|llc|corp|corporation|co)\.?$)|office|headquarters|wholesale|distribut|foodservice|"
    r"library|regional|warehouse|supplier|\bltd\b", re.I)

places = c.sql(f"""
    SELECT name, taxonomy.primary AS cat, taxonomy.hierarchy AS hier, basic_category,
           confidence, ST_X(geometry) lon, ST_Y(geometry) lat,
           addresses[1].freeform AS addr
    FROM '{RAW}/place.parquet'
    WHERE name IS NOT NULL
      AND coalesce(operating_status, 'open') = 'open'
      AND confidence >= 0.5
""").fetchall()

out = []
for name, cat, hier, basic, conf, plon, plat, addr in places:
    if name.strip() in DROP or NOT_A_STOREFRONT.search(name.strip()):
        continue
    hier = set(hier or []) | {cat, basic}
    lname = name.strip().lower()
    for bucket, (cats, name_re) in BUCKETS.items():
        hit = bool(hier & set(cats))
        if not hit and name_re and cat not in NAME_RULE_BLOCK and re.search(name_re, lname):
            hit = True
        if bucket == "laundry" and hit and cat == "dry_cleaning" and "laund" not in lname:
            hit = False
        if hit:
            out.append([bucket, name.strip(), plon, plat, addr or ""])
            break  # one bucket per place

# Transit, bus stops and bike share come from Overture base/infrastructure (OSM-derived), which has
# every T stop in the right place; the places theme misses stations (e.g. Savin Hill) or puts them km off.
INFRA = {"subway_station": "transit", "railway_station": "transit", "railway_halt": "transit",
         "ferry_terminal": "transit", "bus_stop": "bus", "bus_station": "bus", "bicycle_rental": "bikeshare"}
for cls, name, ilon, ilat in c.sql(f"""
    SELECT class, name, ST_X(ST_Centroid(geometry)), ST_Y(ST_Centroid(geometry))
    FROM '{RAW}/infrastructure_transit.parquet'
    WHERE class IN {tuple(INFRA)} AND name IS NOT NULL
""").fetchall():
    label = name.strip()
    if cls == "ferry_terminal" and "ferry" not in label.lower():
        label += " ferry"
    out.append([INFRA[cls], label, ilon, ilat, ""])

# de-duplicate: same bucket + same normalised name within 80 m (400 m for stations: one per direction/platform)
def norm(s):
    return re.sub(r"[^a-z0-9]", "", s.lower().replace("mbta", "").replace("station", ""))

out.sort(key=lambda r: (r[0], norm(r[1])))
deduped = []
for r in out:
    dup = False
    for q in reversed(deduped[-40:]):
        if q[0] == r[0] and norm(q[1]) == norm(r[1]) and hav(q[2], q[3], r[2], r[3]) < (400 if r[0] == "transit" else 80):
            dup = True; break
    if not dup:
        deduped.append(r)

px, py = to_xy([r[2] for r in deduped], [r[3] for r in deduped])
dist, idx = tree.query(np.column_stack([px, py]))
final = []
for r, d, i in zip(deduped, dist, idx):
    if d > 250:  # place not near any walkable way: probably mis-located or outside the network
        continue
    final.append([r[0], r[1], round(r[2], 6), round(r[3], 6), int(i), int(round(d)), r[4], len(final)])

# Parks: Overture land_use polygons. A park is reachable at its edge, not its centroid, so each park
# becomes several "access points" sampled along its boundary every ~50 m, sharing one group id (gid).
parks = c.sql(f"""
    SELECT coalesce(name, CASE class WHEN 'dog_park' THEN 'Dog park' ELSE 'Unnamed park' END) AS name,
           ST_AsWKB(geometry) g, ST_Area_Spheroid(geometry) area
    FROM '{RAW}/land_use_park.parquet'
    WHERE class IN ('park', 'dog_park', 'village_green') AND (name IS NOT NULL OR ST_Area_Spheroid(geometry) > 4000)
      AND ST_Area_Spheroid(geometry) > 1500
""").fetchall()
n_parks = 0
for name, g, area in parks:
    if name in DROP:
        continue
    geom = wkb.loads(bytes(g))
    rings = [geom.exterior] if geom.geom_type == "Polygon" else [p.exterior for p in geom.geoms]
    samples = []
    for ring in rings:
        L = ring.length  # degrees
        steps = max(4, min(200, int(L * M_PER_DEG_LAT / 50)))
        samples += [ring.interpolate(k / steps, normalized=True).coords[0] for k in range(steps)]
    sx, sy = to_xy([p[0] for p in samples], [p[1] for p in samples])
    d, idx = tree.query(np.column_stack([sx, sy]))
    gid = len(final)
    cen = geom.representative_point()
    seen = set()
    for (slon, slat), dd, ii in zip(samples, d, idx):
        if dd > 60 or int(ii) in seen:
            continue
        seen.add(int(ii))
        final.append(["park", name.strip(), round(cen.x, 6), round(cen.y, 6), int(ii), int(round(dd)), f"{area / 4047:.1f} acres" if area > 4047 else "", gid])
    n_parks += bool(seen)
counts = collections.Counter(r[0] for r in final if r[0] != "park")
counts["park"] = n_parks
print("places by bucket:", dict(counts))
with open(os.path.join(OUT, "places.json"), "w") as f:
    json.dump(final, f, separators=(",", ":"))

# ---------------------------------------------------------------- addresses
ABBR = {"STREET": "St", "AVENUE": "Ave", "ROAD": "Rd", "PLACE": "Pl", "TERRACE": "Ter", "COURT": "Ct",
        "SQUARE": "Sq", "BOULEVARD": "Blvd", "DRIVE": "Dr", "PARKWAY": "Pkwy", "HIGHWAY": "Hwy",
        "LANE": "Ln", "CIRCLE": "Cir", "WHARF": "Wharf"}


def pretty_street(s):
    words = s.split()
    return " ".join(ABBR.get(w, w.title() if not re.match(r"^\d", w) else w.lower()) for w in words)


addrs = c.sql(f"""
    SELECT number, street, coalesce(address_levels[2].value, postal_city, '') AS city,
           avg(ST_X(geometry)) lon, avg(ST_Y(geometry)) lat
    FROM '{RAW}/address.parquet'
    WHERE number IS NOT NULL AND street IS NOT NULL
    GROUP BY 1, 2, 3
""").fetchall()
print("unique addresses:", len(addrs))

shards = collections.defaultdict(lambda: collections.defaultdict(list))
for num, street, city, alon, alat in addrs:
    st = pretty_street(street.strip())
    key = (st, city.title())
    letter = re.sub(r"[^a-z0-9]", "", st.lower())[:1] or "_"
    if letter.isdigit():
        letter = "0"
    shards[letter][key].append([num, round(alon, 6), round(alat, 6)])

for letter, streets in shards.items():
    data = [[st, city, sorted(nums, key=lambda n: (int(re.sub(r"\D", "", n[0]) or 0), n[0]))]
            for (st, city), nums in sorted(streets.items())]
    with open(os.path.join(OUT, "addr", f"{letter}.json"), "w") as f:
        json.dump(data, f, separators=(",", ":"))

meta = dict(release=RELEASE, nodes=int(len(lon)), edges=len(E), places=dict(counts),
            addresses=len(addrs), shards=sorted(shards.keys()),
            bbox=[-71.20, 42.28, -70.98, 42.42])
with open(os.path.join(OUT, "meta.json"), "w") as f:
    json.dump(meta, f, indent=1)
print(json.dumps(meta))

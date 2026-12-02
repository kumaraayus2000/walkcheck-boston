"""Turn the raw Overture slices for Massachusetts into the static, tiled files the web app loads.

The state is ~5M walkable nodes, far too much for one download, so everything is cut into tiles of
0.08° lon x 0.06° lat (~6.6 x 6.7 km). A 25-minute walk is ≤2 km, so the app never needs more than
the 2x2 block of tiles around an apartment.

Outputs (public/data/):
  t/<id>.bin.gz   walking network for one tile: its nodes (lon/lat, town) and the edges that start in it.
                  Edge ends are global node ids, gid = tile_id << 20 | index_in_tile, so tiles stitch.
  t/<id>.json     places (essentials, transit, parks) and neighbourhood points snapped to that tile's nodes
  addr/<xx>.json  address search index, sharded by the first two letters of the street name
  towns.json      the 351 towns (+ villages Overture lists), with county
  meta.json       release, tile grid, counts

Run:  .venv/bin/python scripts/02_build.py      (~5 min, ~3 GB RAM)
"""
import gzip, json, math, os, re, shutil, struct, collections, time
import duckdb, numpy as np, shapely
from shapely import wkb
from shapely.geometry import LineString
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

ROOT = os.path.join(os.path.dirname(__file__), "..")
RAW = os.path.join(ROOT, "data", "raw")
OUT = os.path.join(ROOT, "public", "data")
RELEASE = "2026-11-18.0"
T0 = time.time()

# tile grid (shared with src/tiles.ts)
X0, Y0, TW, TH, NX = -73.6, 41.1, 0.08, 0.06, 48


def tile_of(lon, lat):
    return (np.floor((np.asarray(lat) - Y0) / TH).astype(np.int64) * NX
            + np.floor((np.asarray(lon) - X0) / TW).astype(np.int64))


for d in ("t", "addr"):
    shutil.rmtree(os.path.join(OUT, d), ignore_errors=True)
    os.makedirs(os.path.join(OUT, d))
for old in ("graph.bin.gz", "places.json", "hood.json"):
    if os.path.exists(os.path.join(OUT, old)):
        os.remove(os.path.join(OUT, old))

c = duckdb.connect()
c.sql("LOAD spatial; SET geometry_always_xy = true;")

M_PER_DEG_LAT = 111_320.0
M_PER_DEG_LON = 111_320.0 * math.cos(math.radians(42.2))


def to_xy(lon, lat):
    return np.column_stack([np.asarray(lon) * M_PER_DEG_LON, np.asarray(lat) * M_PER_DEG_LAT])


def hav(lon1, lat1, lon2, lat2):
    return math.hypot((lon2 - lon1) * M_PER_DEG_LON, (lat2 - lat1) * M_PER_DEG_LAT)


def log(*a):
    print(f"[{time.time() - T0:5.0f}s]", *a, flush=True)


# ---------------------------------------------------------------- walking graph
# Pedestrians can't use motorways; everything else (incl. footways, steps, sidewalks) stays.
rows = c.sql(f"""
    SELECT id, connectors, ST_AsWKB(geometry) AS g
    FROM '{RAW}/segment.parquet'
    WHERE subtype = 'road' AND class <> 'motorway'
""").fetchall()
log("walkable segments:", len(rows))

conn_index = {}
node_lon, node_lat = [], []
eu, ev, ew = [], [], []


def new_node(x, y):
    node_lon.append(x); node_lat.append(y)
    return len(node_lon) - 1


def conn_node(cid, x, y):
    n = conn_index.get(cid)
    if n is None:
        n = conn_index[cid] = new_node(x, y)
    return n


SIMPLIFY_DEG = 0.00004  # ~4 m: keeps curves recognisable, drops most vertices
for seg_id, conns, g in rows:
    conns = sorted(conns or [], key=lambda k: k["at"])
    if len(conns) < 2:
        continue
    line = wkb.loads(bytes(g))
    if line.geom_type != "LineString":
        continue
    coords = list(line.coords)
    cum = [0.0]
    for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
        cum.append(cum[-1] + hav(x1, y1, x2, y2))
    total = cum[-1]
    if total == 0:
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
        pts = list(LineString([pa] + inner + [pb]).simplify(SIMPLIFY_DEG, preserve_topology=False).coords)
        prev = conn_node(a["connector_id"], *pa)
        for k in range(1, len(pts) - 1):
            mid = new_node(*pts[k])
            eu.append(prev); ev.append(mid); ew.append(hav(*pts[k - 1], *pts[k]))
            prev = mid
        end = conn_node(b["connector_id"], *pb)
        if end != prev:
            eu.append(prev); ev.append(end); ew.append(hav(*pts[-2], *pb))
del rows, conn_index
N = len(node_lon)
log("raw nodes:", N, "edges:", len(eu))

# Keep every component big enough to be a real street network (islands like Nantucket and
# Martha's Vineyard are their own components); drop tiny disconnected fragments.
eu = np.array(eu, dtype=np.int64); ev = np.array(ev, dtype=np.int64); ew = np.array(ew)
A = csr_matrix((np.ones(len(eu)), (eu, ev)), shape=(N, N))
ncomp, label = connected_components(A, directed=False)
sizes = np.bincount(label)
keep = sizes[label] >= 100
lon = np.array(node_lon)[keep]; lat = np.array(node_lat)[keep]
del node_lon, node_lat, A
old2new = -np.ones(N, dtype=np.int64); old2new[keep] = np.arange(keep.sum())
em = keep[eu]
eu, ev, ew = old2new[eu[em]], old2new[ev[em]], ew[em]
N = len(lon)
log(f"kept {N} nodes in {int((sizes >= 100).sum())} components (dropped {ncomp - int((sizes >= 100).sum())} fragments)")

# ---------------------------------------------------------------- towns (Overture divisions)
towns = c.sql(f"""
    WITH loc AS (SELECT name, geometry g, ST_Area_Spheroid(geometry) area FROM '{RAW}/division_area.parquet'
                 WHERE region = 'US-MA' AND subtype = 'locality' AND class = 'land'),
         cty AS (SELECT replace(name, ' County', '') AS name, geometry g, ST_Area_Spheroid(geometry) area
                 FROM '{RAW}/division_area.parquet' WHERE region = 'US-MA' AND subtype = 'county' AND class = 'land')
    -- county = the one a town overlaps most (coastal town outlines poke past county outlines)
    SELECT loc.name, arg_max(cty.name, ST_Area(ST_Intersection(cty.g, loc.g))) AS county, loc.area,
           ST_AsWKB(any_value(loc.g))
    FROM loc LEFT JOIN cty ON ST_Intersects(cty.g, loc.g)
    GROUP BY loc.name, loc.area
    UNION ALL
    -- counties with no town outline at all are a single town (Nantucket: town and county are one)
    SELECT cty.name, cty.name, cty.area, ST_AsWKB(cty.g) FROM cty
    WHERE NOT EXISTS (SELECT 1 FROM loc WHERE ST_Intersects(loc.g, cty.g))
    ORDER BY 3 DESC
""").fetchall()
town_geoms = [wkb.loads(bytes(t[3])) for t in towns]
log("towns:", len(towns))
# largest containing polygon wins (a town beats a village inside it); towns are sorted big->small
tree_t = shapely.STRtree(town_geoms)
node_town = np.full(N, 0xFFFF, dtype=np.int64)
pi, ti = tree_t.query(shapely.points(lon, lat), predicate="within")
order = np.argsort(-ti)  # assign small first so the largest (lowest index) overwrites
node_town[pi[order]] = ti[order]
log("nodes in MA towns:", int((node_town != 0xFFFF).sum()))
assert all(t[1] for t in towns), [t[0] for t in towns if not t[1]]
json.dump([[t[0], t[1]] for t in towns],
          open(os.path.join(OUT, "towns.json"), "w"), separators=(",", ":"))

# ---------------------------------------------------------------- tiles: node ids
tile = tile_of(lon, lat)
order = np.lexsort((lon, tile))          # group by tile, then west->east (compresses well)
local = np.empty(N, dtype=np.int64)
gid = np.empty(N, dtype=np.int64)
tiles, starts = np.unique(tile[order], return_index=True)
bounds = list(starts) + [N]
for k, t in enumerate(tiles):
    idx = order[bounds[k]:bounds[k + 1]]
    assert len(idx) < (1 << 20)
    local[idx] = np.arange(len(idx))
    gid[idx] = (int(t) << 20) | np.arange(len(idx))
log("tiles:", len(tiles), "max nodes/tile:", int(np.max(np.diff(bounds))))

kd = cKDTree(to_xy(lon, lat))

# ---------------------------------------------------------------- places
# Overture categories are noisy (many CVS stores are tagged "shopping", Trader Joe's is a
# "specialty_foods_store"), so each bucket = taxonomy match OR a known-brand name match.
GROCERS = (r"whole foods market|trader joe'?s|star market|stop & shop|shaw'?s|roche bros\.?|market basket|"
           r"wegmans|h ?mart|aldi|target|target grocery|price chopper|big y( world class market)?|hannaford|"
           r"walmart supercenter|stop and shop|daily table|tropical foods|foodmaster|super stop & shop")
BUCKETS = {
    "grocery":    (["grocery_store", "supermarket", "asian_grocery_store", "international_grocery_store",
                    "organic_grocery_store", "kosher_grocery_store", "mexican_grocery_store"], rf"^({GROCERS})$"),
    "pharmacy":   (["pharmacy", "pharmacy_and_drug_store", "drugstore"],
                   r"^(cvs|cvs pharmacy|walgreens|walgreens pharmacy)$"),
    "laundry":    (["laundromat", "laundry_service"], r"laundromat|laundry"),
    "coffee":     (["coffee_shop", "cafe"], r"^(dunkin'?( donuts)?|starbucks.*)$"),
    "gym":        (["gym", "fitness_studio", "boxing_gym", "rock_climbing_gym"], r"^(planet fitness|ymca.*|blink fitness)$"),
    "convenience": (["convenience_store"], None),
    "food":       (["restaurant", "casual_eatery", "fast_food_restaurant", "pizza_restaurant", "sandwich_shop"], None),
}
NAME_RULE_BLOCK = {"atm", "money_transfer_service", "florist", "shipping_or_delivery_service",
                   "corporate_or_business_office", "ev_charging_station", "employment_agency",
                   "education", "school", "audio_visual_equipment_store", "business_consulting",
                   "real_estate_agent", "parking", "dry_cleaning", "gas_station"}
OVERRIDES = json.load(open(os.path.join(ROOT, "data", "overrides.json")))
DROP = set(OVERRIDES["drop_names"])
# business-registry records and offices aren't storefronts: "Tjs Family Inc", "Skb Wholesale", "Trader Joe's HQ"
NOT_A_STOREFRONT = re.compile(
    r"(\b(inc|llc|corp|corporation|co)\.?$)|office|headquarters|wholesale|distribut|foodservice|"
    r"library|warehouse|supplier|\bltd\b", re.I)

# Overture's grocery_store category also holds corner stores, liquor stores and delis, and its pharmacy
# category holds hospital programs and consultancies; a renter asking "nearest grocery?" means a supermarket.
LOOKS_CONVENIENCE = re.compile(r"\b(variety|convenience|smoke|tobacco|vape|mini ?mart|food ?mart|cigar|pantry|"
                               r"corner store|deli|news|bodega|tedeschi|white hen|7-eleven|cumberland farms)\b", re.I)
REALLY_GROCERY = re.compile(r"supermarket|super market|grocery|groceries|marketplace|\bfoods\b", re.I)
LIQUOR = re.compile(r"\b(liquors?|spirits|wines?|package store|package and|beer)\b", re.I)
NOT_GROCERY = re.compile(r"^sandwich$|coffee bar|bakery$|cafe$", re.I)
NOT_RETAIL_PHARMACY = re.compile(r"outreach|program|residency|universit|hospital|outpatient|consult|solutions|"
                                 r"admixture|services?\b|compound|pharma service|hearing|research|institute", re.I)


def refine(bucket, name):
    """Second opinion on a bucket from the name. Returns the bucket to use, or None to drop."""
    if bucket == "grocery":
        if NOT_GROCERY.search(name):
            return None
        if LIQUOR.search(name) and not REALLY_GROCERY.search(name):
            return None
        if LOOKS_CONVENIENCE.search(name) and not REALLY_GROCERY.search(name):
            return "convenience"
    if bucket == "pharmacy" and NOT_RETAIL_PHARMACY.search(name):
        return None
    return bucket


# Police stations: Overture's police_station category also holds the police academy, unions, evidence
# depots, sheriff's offices and even a fictional town's department, so the name must say police and
# must not be one of those.
IS_POLICE = re.compile(r"police|trooper|barracks", re.I)
NOT_A_STATION = re.compile(r"academy|garage|evidence|supply|union|federation|foundation|association|league|"
                           r"gaelic|junior|detective|resource officer|school police|911|sheriff|correction|"
                           r"constable|customs|code enforcement|harbor patrol|mystic falls|credit|auxiliary|"
                           r"benevolent|fraternal|retire|museum|training|records|explorer|beat|hotline|crime line|"
                           r"community|relations|review|advisory|accountability|animal control|dog warden|canine|"
                           r"crime prevention|dispatch|cadets|youth|patches|tag division|investigation|irish american|"
                           r"emergency$|^police depot$|mounted|"
                           # campus/hospital police serve their institution, not the neighbourhood
                           r"universit|college|campus|school|institute|hospital|medical|\bmit\b|harvard|tufts|"
                           r"northeastern|simmons|suffolk|emerson|berklee|wentworth|umass|amherst college|wpi|"
                           r"^(wit|bu|bc|umb|mcphs|massart|lasell|bentley|brandeis|clark|holy cross|smith|wellesley)\b", re.I)

out = []
for name, cat, hier, basic, plon, plat, addr in c.sql(f"""
    SELECT name, taxonomy.primary, taxonomy.hierarchy, basic_category, ST_X(geometry), ST_Y(geometry),
           addresses[1].freeform
    FROM '{RAW}/place.parquet'
    WHERE name IS NOT NULL AND coalesce(operating_status, 'open') = 'open' AND confidence >= 0.5
""").fetchall():
    name = name.strip()
    h = set(hier or []) | {cat, basic}
    if "police_station" in h or (cat == "government_office" and IS_POLICE.search(name)):
        if IS_POLICE.search(name) and not NOT_A_STATION.search(name) and name not in DROP:
            out.append(["police", name, plon, plat, addr or ""])
        continue
    if name in DROP or NOT_A_STOREFRONT.search(name):
        continue
    lname = name.lower()
    for bucket, (cats, name_re) in BUCKETS.items():
        hit = bool(h & set(cats))
        if not hit and name_re and cat not in NAME_RULE_BLOCK and re.search(name_re, lname):
            hit = True
        if bucket == "laundry" and hit and cat == "dry_cleaning" and "laund" not in lname:
            hit = False
        if hit:
            bucket = refine(bucket, name)
            if bucket:
                out.append([bucket, name, plon, plat, addr or ""])
            break
log("places bucketed:", len(out))

# Transit, bus stops and bike share: Overture base/infrastructure (OSM-derived) is far more complete and
# accurate than the places theme (which missed Savin Hill station and put others km away).
INFRA = {"subway_station": "transit", "railway_station": "transit", "railway_halt": "transit",
         "ferry_terminal": "transit", "bus_stop": "bus", "bus_station": "bus", "bicycle_rental": "bikeshare"}
for cls, name, ilon, ilat in c.sql(f"""
    SELECT class, name, ST_X(ST_Centroid(geometry)), ST_Y(ST_Centroid(geometry))
    FROM '{RAW}/infrastructure_transit.parquet' WHERE class IN {tuple(INFRA)} AND name IS NOT NULL
""").fetchall():
    label = name.strip()
    if cls == "ferry_terminal" and "ferry" not in label.lower():
        label += " ferry"
    out.append([INFRA[cls], label, ilon, ilat, ""])


def norm(s):
    return re.sub(r"[^a-z0-9]", "", s.lower().replace("mbta", "").replace("station", ""))


# de-duplicate: same bucket + name within 80 m (400 m for stations: one per platform/direction)
out.sort(key=lambda r: (r[0], norm(r[1]), round(r[3], 2)))
deduped = []
for r in out:
    if not any(q[0] == r[0] and norm(q[1]) == norm(r[1]) and
               hav(q[2], q[3], r[2], r[3]) < (400 if r[0] == "transit" else 80) for q in deduped[-30:]):
        deduped.append(r)
dist, idx = kd.query(to_xy([r[2] for r in deduped], [r[3] for r in deduped]))
per_tile = collections.defaultdict(lambda: {"places": [], "vibe": []})
group = 0
counts = collections.Counter()
for r, d, i in zip(deduped, dist, idx):
    if d > 250:  # not near any walkable way: mis-located, or offshore
        continue
    per_tile[int(tile[i])]["places"].append([r[0], r[1], round(r[2], 6), round(r[3], 6), int(gid[i]), int(round(d)), r[4], group])
    group += 1
    counts[r[0]] += 1

# Parks: land_use polygons, reachable at their edge, so each park gets access points every ~50 m
# along its boundary, all sharing one group id.
for name, g, area in c.sql(f"""
    SELECT coalesce(name, CASE class WHEN 'dog_park' THEN 'Dog park' ELSE 'Unnamed park' END),
           ST_AsWKB(geometry), ST_Area_Spheroid(geometry)
    FROM '{RAW}/land_use_park.parquet'
    WHERE class IN ('park', 'dog_park', 'village_green') AND ST_Area_Spheroid(geometry) > 1500
      AND (name IS NOT NULL OR ST_Area_Spheroid(geometry) > 4000)
""").fetchall():
    if name in DROP:
        continue
    geom = wkb.loads(bytes(g))
    rings = [geom.exterior] if geom.geom_type == "Polygon" else [p.exterior for p in geom.geoms]
    samples = []
    for ring in rings:
        steps = max(4, min(300, int(ring.length * M_PER_DEG_LAT / 50)))
        samples += [ring.interpolate(k / steps, normalized=True).coords[0] for k in range(steps)]
    d, ii = kd.query(to_xy([p[0] for p in samples], [p[1] for p in samples]))
    cen = geom.representative_point()
    info = f"{area / 4047:.1f} acres" if area > 4047 else ""
    seen = set()
    for dd, i in zip(d, ii):
        if dd > 60 or int(i) in seen:
            continue
        seen.add(int(i))
        per_tile[int(tile[i])]["places"].append(["park", name.strip(), round(cen.x, 6), round(cen.y, 6), int(gid[i]), int(round(dd)), info, group])
    if seen:
        group += 1
        counts["park"] += 1
log("places by bucket:", dict(counts))

# ---------------------------------------------------------------- neighbourhood character points
VIBE = {
    "nightlife": {"bar", "pub", "cocktail_bar", "sports_bar", "lounge", "dance_club", "music_venue",
                  "brewery", "comedy_club", "wine_bar", "beer_bar", "karaoke"},
    "family": {"elementary_school", "preschool", "day_care_preschool", "child_care_and_day_care",
               "middle_school", "pediatric_clinic", "childrens_museum"},
    "students": {"college_university", "campus_building"},
    "arts": {"museum", "art_gallery", "performing_arts_venue", "theatre_venue", "movie_theater"},
    "dining": {"restaurant", "casual_eatery", "cafe", "coffee_shop", "bakery"},
    "shops": {"shopping"},
}
VG = list(VIBE)
vrows = []
for hier, vx, vy in c.sql(f"""
    SELECT taxonomy.hierarchy, ST_X(geometry), ST_Y(geometry) FROM '{RAW}/place.parquet'
    WHERE coalesce(operating_status, 'open') = 'open' AND confidence >= 0.5 AND name IS NOT NULL
""").fetchall():
    h = set(hier or [])
    for k, cats in VIBE.items():
        if h & cats:
            vrows.append((VG.index(k), vx, vy)); break
for vx, vy in c.sql(f"""SELECT ST_X(ST_PointOnSurface(geometry)), ST_Y(ST_PointOnSurface(geometry))
                        FROM '{RAW}/land_use_park.parquet' WHERE class = 'playground'""").fetchall():
    vrows.append((VG.index("family"), vx, vy))
d, ii = kd.query(to_xy([r[1] for r in vrows], [r[2] for r in vrows]))
for r, dd, i in zip(vrows, d, ii):
    if dd <= 150:
        per_tile[int(tile[i])]["vibe"] += [r[0], int(gid[i])]
log("vibe points:", len(vrows))

# ---------------------------------------------------------------- write tiles
# edges are stored in the tile of their first node; ends are global ids
etile = tile[eu]
eorder = np.argsort(etile, kind="stable")
etiles, estarts = np.unique(etile[eorder], return_index=True)
ebounds = dict(zip(etiles.tolist(), zip(estarts.tolist(), list(estarts[1:]) + [len(eu)])))
wdm = np.clip(np.round(ew * 10), 1, 65535).astype("<u2")
total_bytes = 0
for k, t in enumerate(tiles.tolist()):
    idx = order[bounds[k]:bounds[k + 1]]
    s, e = ebounds.get(t, (0, 0))
    ei = eorder[s:e]
    buf = (b"WCT1" + struct.pack("<III", t, len(idx), len(ei))
           + np.round(lon[idx] * 1e6).astype("<i4").tobytes()
           + np.round(lat[idx] * 1e6).astype("<i4").tobytes()
           + node_town[idx].astype("<u2").tobytes()
           + local[eu[ei]].astype("<u4").tobytes()
           + gid[ev[ei]].astype("<u4").tobytes()
           + wdm[ei].tobytes())
    path = os.path.join(OUT, "t", f"{t}.bin.gz")
    with gzip.open(path, "wb", compresslevel=9) as f:
        f.write(buf)
    total_bytes += os.path.getsize(path)
    data = per_tile.get(t, {"places": [], "vibe": []})
    with open(os.path.join(OUT, "t", f"{t}.json"), "w") as f:
        json.dump(data, f, separators=(",", ":"))
log(f"wrote {len(tiles)} tiles, graph {total_bytes / 1e6:.1f} MB gzipped")

# ---------------------------------------------------------------- addresses (Massachusetts only)
ABBR = {"STREET": "St", "AVENUE": "Ave", "ROAD": "Rd", "PLACE": "Pl", "TERRACE": "Ter", "COURT": "Ct",
        "SQUARE": "Sq", "BOULEVARD": "Blvd", "DRIVE": "Dr", "PARKWAY": "Pkwy", "HIGHWAY": "Hwy",
        "LANE": "Ln", "CIRCLE": "Cir", "WHARF": "Wharf"}


def pretty_street(s):
    return " ".join(ABBR.get(w, w.title() if not re.match(r"^\d", w) else w.lower()) for w in s.split())


def shard_key(street):
    k = re.sub(r"[^a-z0-9]", "", street.lower())[:2]
    if not k:
        return "_"
    return "0" if k[0].isdigit() else k.ljust(2, "_")


addrs = c.sql(f"""
    SELECT number, street, coalesce(address_levels[2].value, postal_city, '') AS city,
           avg(ST_X(geometry)), avg(ST_Y(geometry))
    FROM '{RAW}/address.parquet'
    WHERE number IS NOT NULL AND street IS NOT NULL AND address_levels[1].value = 'MA'
    GROUP BY 1, 2, 3
""").fetchall()
log("unique MA addresses:", len(addrs))
shards = collections.defaultdict(lambda: collections.defaultdict(list))
for num, street, city, ax, ay in addrs:
    st = pretty_street(street.strip())
    shards[shard_key(st)][(st, city.title())].append([num, round(ax, 6), round(ay, 6)])
del addrs
biggest = 0
for key, streets in shards.items():
    data = [[st, city, sorted(nums, key=lambda n: (int(re.sub(r"\D", "", n[0]) or 0), n[0]))]
            for (st, city), nums in sorted(streets.items())]
    path = os.path.join(OUT, "addr", f"{key}.json")
    with open(path, "w") as f:
        json.dump(data, f, separators=(",", ":"))
    biggest = max(biggest, os.path.getsize(path))
log(f"address shards: {len(shards)}, biggest {biggest / 1e6:.1f} MB raw")

# `build` versions every data URL the app fetches, so a redeploy never mixes old cached files with new ones
meta = dict(release=RELEASE, build=time.strftime("%Y%m%d%H%M%S"), grid=dict(x0=X0, y0=Y0, w=TW, h=TH, nx=NX), tiles=sorted(tiles.tolist()),
            nodes=int(N), edges=int(len(eu)), places=dict(counts), towns=len(towns),
            vibe_groups=VG, shards=sorted(shards.keys()))
json.dump(meta, open(os.path.join(OUT, "meta.json"), "w"), separators=(",", ":"))
log("done")

"""Download the last 12 months of reported crime from each city's open-data portal and give every
incident a lat/lon. Output: data/crime.csv (committed, so a city whose portal is down keeps last week's rows)  (city, date, kind, offense, lon, lat, precision)

  Boston      Analyze Boston "Crime Incident Reports" (CKAN): exact coordinates per incident
  Cambridge   Socrata xuad-73uj: block-level address ("2200 Massachusetts Ave") -> geocoded with
              OUR OWN Overture address index (public/data/addr; median of that block's house numbers)
  Somerville  Socrata aghs-hqvg: 2020 census block GEOID -> block centroid from Census TIGERweb
  Brookline   no location-level open data; the app says "not available" instead of guessing

Only crimes a resident would worry about are kept, in two kinds:
  person   - assault, robbery, homicide, threats, kidnapping (sexual offences are redacted by cities)
  property - burglary/break-ins, theft from cars, car & bike theft, vandalism, other larceny
Shoplifting, fraud, drugs, warrants, "investigate person", towing, sick assist etc. are dropped:
they mostly measure retail, police activity or paperwork, not risk to someone living there.

Run: .venv/bin/python scripts/03_crime.py     (needs network; ~1-2 min)
"""
import csv, datetime as dt, glob, io, json, os, re, sys, time, urllib.parse, urllib.request, collections

ROOT = os.path.join(os.path.dirname(__file__), "..")
RAW = os.path.join(ROOT, "data", "raw")
TODAY = dt.date.today()
SINCE = TODAY - dt.timedelta(days=365)
UA = {"User-Agent": "walkcheck-data-build/1.0"}


def get(url, tries=3):
    for k in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120) as r:
                return r.read()
        except Exception as e:  # noqa: BLE001
            if k == tries - 1:
                raise
            print("  retry", url[:80], e, file=sys.stderr)
            time.sleep(3 * (k + 1))


PERSON = re.compile(r"assault|robbery|homicide|murder|manslaughter|threat|kidnap|intimidation|shooting|"
                    r"stabbing|weapon violation|carjack|aggravated", re.I)
PROPERTY = re.compile(r"burglar|breaking|housebreak|commercial break|b&e|larceny|theft|stolen|vandal|mal\.? ?dest|malicious|"
                      r"auto theft|motor vehicle theft|bicycle|bike|arson|graffiti|trespass", re.I)
EXCLUDE = re.compile(r"shoplift|fraud|forgery|counterfeit|embezzl|identity|credit card|false pretense|"
                     r"accident|recovered|towed|lost|found|missing|sick|investigate|warrant|drug|"
                     r"liquor|disorderly|verbal|harass|license|parking|death invest|service", re.I)


def classify(offense):
    o = offense or ""
    if EXCLUDE.search(o):
        return None
    if PERSON.search(o):
        return "person"
    if PROPERTY.search(o):
        return "property"
    return None


rows = []

# ------------------------------------------------------------------ Boston
def boston():
    pkg = json.loads(get("https://data.boston.gov/api/3/action/package_show?id="
                         "crime-incident-reports-august-2015-to-date-source-new-system"))["result"]
    # yearly CSV resources are named like "2025" / "Crime Incident Reports - 2026"
    years = {str(TODAY.year), str(SINCE.year)}
    res = [r for r in pkg["resources"] if r["format"].upper() == "CSV" and any(y in r["name"] for y in years)]
    n = 0
    for r in res:
        print("  boston", r["name"])
        text = get(r["url"]).decode("utf-8", "replace")
        for rec in csv.DictReader(io.StringIO(text)):
            try:
                d = dt.date.fromisoformat(rec["OCCURRED_ON_DATE"][:10])
                lat, lon = float(rec["Lat"]), float(rec["Long"])
            except (ValueError, KeyError, TypeError):
                continue
            if d < SINCE or not (42.2 < lat < 42.45 and -71.2 < lon < -70.9):
                continue
            kind = classify(rec.get("OFFENSE_DESCRIPTION"))
            if kind:
                rows.append(("Boston", d.isoformat(), kind, rec["OFFENSE_DESCRIPTION"], lon, lat, "exact"))
                n += 1
    return n


# ------------------------------------------------------------------ Cambridge
def cambridge():
    q = urllib.parse.urlencode({"$where": f"date_of_report >= '{SINCE.isoformat()}'", "$limit": 50000,
                                "$select": "date_of_report,crime,location,reporting_area_lat,reporting_area_lon"})
    data = json.loads(get(f"https://data.cambridgema.gov/resource/xuad-73uj.json?{q}"))
    print("  cambridge raw", len(data))
    # geocode "2200 Massachusetts Ave, Cambridge, MA" against Overture addresses in Cambridge
    # Our own address index (public/data/addr, built from Overture by 02_build.py), so this also
    # runs in CI without the raw Overture download.
    by_street = collections.defaultdict(list)
    for path in glob.glob(os.path.join(ROOT, "public", "data", "addr", "*.json")):
        for st, city, nums in json.load(open(path)):
            if city != "Cambridge":
                continue
            for num, lon, lat in nums:
                m = re.match(r"^(\d+)", num)
                if m:
                    by_street[norm_street(st)].append((int(m.group(1)), lon, lat))
    n_ok = n_area = 0
    for rec in data:
        kind = classify(rec.get("crime"))
        if not kind:
            continue
        d = rec["date_of_report"][:10]
        pt, prec = None, None
        m = re.match(r"^(\d+)\s+(.+?),\s*Cambridge", rec.get("location") or "", re.I)
        if m:
            cands = by_street.get(norm_street(m.group(2)))
            if cands:
                num = int(m.group(1))
                block = [c for c in cands if num <= c[0] < num + 100] or \
                        sorted(cands, key=lambda c: abs(c[0] - num))[:5]
                block.sort()
                mid = block[len(block) // 2]
                pt, prec = (mid[1], mid[2]), "block"
        if not pt and rec.get("reporting_area_lat"):
            pt, prec = (float(rec["reporting_area_lon"]), float(rec["reporting_area_lat"])), "area"
        if pt:
            rows.append(("Cambridge", d, kind, rec["crime"], pt[0], pt[1], prec))
            n_ok += prec == "block"; n_area += prec == "area"
    print(f"  cambridge: {n_ok} at block level, {n_area} at reporting-area level")
    return n_ok + n_area


SUFFIX = {"STREET": "ST", "AVENUE": "AVE", "AV": "AVE", "ROAD": "RD", "PLACE": "PL", "TERRACE": "TER",
          "COURT": "CT", "SQUARE": "SQ", "DRIVE": "DR", "PARKWAY": "PKWY", "BOULEVARD": "BLVD", "LANE": "LN"}


def norm_street(s):
    w = re.sub(r"[^A-Z0-9 ]", " ", s.upper()).split()
    return " ".join(SUFFIX.get(x, x) for x in w)


# ------------------------------------------------------------------ Somerville
def somerville():
    data = json.loads(get("https://data.somervillema.gov/resource/aghs-hqvg.json?" + urllib.parse.urlencode({
        "$where": f"year >= '{SINCE.year}'", "$limit": 50000,
        "$select": "year,day_and_month,offense,category,blockcode"})))
    print("  somerville raw", len(data))
    keep = []
    for rec in data:
        try:
            mo, da = map(int, rec["day_and_month"].split("/"))
            d = dt.date(int(rec["year"]), mo, da)
        except (KeyError, ValueError):
            continue
        if d < SINCE or not rec.get("blockcode"):
            continue  # sensitive incidents are published without a location
        kind = classify(rec.get("offense"))
        if kind:
            keep.append((d, kind, rec["offense"], rec["blockcode"].strip()))
    blocks = sorted({k[3] for k in keep})
    cent = {}
    for i in range(0, len(blocks), 80):
        ids = ",".join(f"'{b}'" for b in blocks[i:i + 80])
        url = ("https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/Tracts_Blocks/MapServer/2/query?"
               + urllib.parse.urlencode({"where": f"GEOID IN ({ids})", "outFields": "GEOID,INTPTLAT,INTPTLON",
                                         "returnGeometry": "false", "f": "json"}))
        for f in json.loads(get(url))["features"]:
            a = f["attributes"]
            cent[a["GEOID"]] = (float(a["INTPTLON"]), float(a["INTPTLAT"]))
    print(f"  somerville: {len(blocks)} census blocks, {len(cent)} located")
    n = 0
    for d, kind, off, b in keep:
        if b in cent:
            rows.append(("Somerville", d.isoformat(), kind, off, *cent[b], "block"))
            n += 1
    return n


summary = {}
for name, fn in [("Boston", boston), ("Cambridge", cambridge), ("Somerville", somerville)]:
    print(name)
    try:
        summary[name] = fn()
    except Exception as e:  # noqa: BLE001
        print(f"  !! {name} unavailable: {e}", file=sys.stderr)
        summary[name] = 0

if not any(summary.values()):
    sys.exit("no crime data fetched")

out = os.path.join(ROOT, "data", "crime.csv")
old = {}
if os.path.exists(out):  # keep a city's previous rows if its portal is down today
    for r in csv.reader(open(out)):
        if r and r[0] != "city":
            old.setdefault(r[0], []).append(r)
with open(out, "w", newline="") as f:
    w = csv.writer(f)
    w.writerow(["city", "date", "kind", "offense", "lon", "lat", "precision"])
    for r in rows:
        w.writerow(r)
    for city, rs in old.items():
        if not summary.get(city):
            print(f"  keeping {len(rs)} cached rows for {city}")
            w.writerows(rs)
            summary[city] = len(rs)
json.dump({"fetched": TODAY.isoformat(), "since": SINCE.isoformat(), "counts": summary},
          open(os.path.join(ROOT, "data", "crime_meta.json"), "w"), indent=1)
print(summary)

"""Download raw Overture slices for Greater Boston into data/raw/ (GeoParquet).

Queries the cloud-hosted Overture GeoParquet on S3 directly with DuckDB,
using the per-row bbox column so only matching row groups are fetched.
"""
import os, duckdb

RELEASE = "2026-11-18.0"
# Boston, Cambridge, Somerville, Brookline + edges of neighbouring towns
BBOX = dict(xmin=-71.20, xmax=-70.98, ymin=42.28, ymax=42.42)
S3 = f"s3://overturemaps-us-west-2/release/{RELEASE}"
OUT = os.path.join(os.path.dirname(__file__), "..", "data", "raw")
os.makedirs(OUT, exist_ok=True)

c = duckdb.connect()
c.sql("INSTALL spatial; LOAD spatial; INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';")
where = ("bbox.xmin <= {xmax} AND bbox.xmax >= {xmin} AND "
         "bbox.ymin <= {ymax} AND bbox.ymax >= {ymin}").format(**BBOX)

def grab(theme, typ, cols="*", extra="", out_name=None):
    path = os.path.join(OUT, f"{out_name or typ}.parquet")
    if os.path.exists(path):
        print("skip", path); return
    print("downloading", theme, typ, "...", flush=True)
    c.sql(f"""COPY (SELECT {cols} FROM read_parquet('{S3}/theme={theme}/type={typ}/*', hive_partitioning=1)
              WHERE {where} {extra}) TO '{path}' (FORMAT parquet)""")
    print(" rows:", c.sql(f"SELECT count(*) FROM '{path}'").fetchall()[0][0])

grab("places", "place", "id, names.primary AS name, basic_category, taxonomy, confidence, operating_status, addresses, brand.names.primary AS brand, websites, geometry")
grab("transportation", "segment", "id, subtype, class, subclass, names.primary AS name, connectors, road_flags, access_restrictions, geometry", "AND subtype IN ('road','rail')")
grab("addresses", "address", "id, number, street, unit, postcode, postal_city, address_levels, geometry")
# OSM-derived transit stops/stations (far more complete than places' "train_station" points)
grab("base", "infrastructure", "id, subtype, class, names.primary AS name, geometry", "AND subtype = 'transit'", "infrastructure_transit")
# park polygons, so we can measure the walk to a park's edge rather than its centroid
grab("base", "land_use", "id, subtype, class, names.primary AS name, geometry", "AND subtype IN ('park','recreation')", "land_use_park")
# city boundaries, so each home's crime numbers are compared with homes in the same city
grab("divisions", "division_area", "id, subtype, class, names.primary AS name, region, country, geometry",
     "AND country = 'US' AND subtype IN ('locality','county','neighborhood','macrohood')")

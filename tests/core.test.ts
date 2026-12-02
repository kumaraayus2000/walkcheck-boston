import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseTile, buildGraph, tilesAround, nearestNode, entryPoints, walkFrom, pathTo, metres } from "../src/graph.ts";
import { search, shardsFor, parseQuery, normalise } from "../src/geocode.ts";
import { percentile, computeHood, describe } from "../src/hood.ts";

const D = new URL("../public/data/", import.meta.url);
const json = (p: string) => JSON.parse(readFileSync(new URL(p, D), "utf8"));
const meta = json("meta.json");
const towns: [string, string][] = json("towns.json");
const hood = json("hood.json");

/** Same as the app: load the tiles around a point and stitch them. */
function around(lon: number, lat: number) {
  const ids = tilesAround(meta.grid, lon, lat, 2300).filter((id) => existsSync(new URL(`t/${id}.bin.gz`, D)));
  const tiles = ids.map((id) => { const b = gunzipSync(readFileSync(new URL(`t/${id}.bin.gz`, D))); return parseTile(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); });
  const g = buildGraph(tiles);
  const places: any[] = [], vibe: number[] = [];
  for (const id of ids) {
    const j = json(`t/${id}.json`);
    for (const p of j.places) { const n = g.local(p[4]); if (n >= 0) places.push([...p.slice(0, 4), n, ...p.slice(5)]); }
    for (let i = 0; i < j.vibe.length; i += 2) { const n = g.local(j.vibe[i + 1]); if (n >= 0) vibe.push(j.vibe[i], n); }
  }
  const s = nearestNode(g, lon, lat)!;
  const w = walkFrom(g, s.node, s.dist, 2400);
  return { g, places, vibe, s, w, town: towns[g.town[s.node]] };
}
function nearestOf(a: ReturnType<typeof around>, bucket: string) {
  let best: { name: string; min: number } | null = null;
  for (const p of a.places) {
    if (p[0] !== bucket || !isFinite(a.w.dist[p[4]])) continue;
    const min = (a.w.dist[p[4]] + p[5]) / 80;
    if (!best || min < best.min) best = { name: p[1], min };
  }
  return best!;
}

test("tiles stitch into one connected network across tile edges", () => {
  // Northeastern -> Downtown Crossing crosses a tile boundary
  const a = around(-71.0886, 42.3398);
  const b = nearestNode(a.g, -71.0598, 42.3554)!;
  const w = walkFrom(a.g, a.s.node, 0, 6000);
  const crow = metres(a.g.lon[a.s.node], a.g.lat[a.s.node], a.g.lon[b.node], a.g.lat[b.node]);
  assert.ok(w.dist[b.node] >= crow && w.dist[b.node] < crow * 1.6, `${w.dist[b.node]} vs ${crow}`);
  assert.equal(pathTo(a.g, w, b.node)[0][0], a.g.lon[a.s.node]);
});

test("at most 4 tiles are needed for a 25-minute walk", () => {
  for (const [lon, lat] of [[-71.06, 42.36], [-72.63, 42.32], [-70.1, 41.28]])
    assert.ok(tilesAround(meta.grid, lon, lat, 2300).length <= 4);
});

test("town of a home comes from Overture divisions", () => {
  for (const [lon, lat, town] of [
    [-71.1167, 42.3744, "Cambridge"], [-71.0995, 42.3876, "Somerville"], [-71.0589, 42.3601, "Boston"],
    [-71.1212, 42.3420, "Brookline"], [-73.2454, 42.4501, "Pittsfield"], [-70.0995, 41.2835, "Nantucket"],
    [-72.6330, 42.3190, "Northampton"],
  ] as const) assert.equal(around(lon, lat).town[0], town);
});

// Ground truth from local knowledge: nearest T / rail station and a sane walk time
for (const [label, lon, lat, station, maxMin] of [
  ["49 Savin Hill Ave", -71.05646, 42.31272, /Savin Hill/, 8],
  ["360 Huntington Ave", -71.08889, 42.34006, /Northeastern/, 5],
  ["Harvard Yard", -71.1167, 42.3744, /Harvard/, 6],
  // Union Station's point sits on the platform; its nearest path is the service road behind, so ~15 vs ~12 real
  ["Worcester City Hall", -71.8023, 42.2626, /Union Station|Worcester/, 17],
  ["Springfield Court Square", -72.5894, 42.1015, /Springfield/, 15],
] as const) {
  test(`nearest station to ${label} is ${station}`, () => {
    const r = nearestOf(around(lon, lat), "transit");
    assert.match(r.name, station);
    assert.ok(r.min <= maxMin, `${r.min.toFixed(1)} min`);
  });
}

test("rural homes honestly have nothing within 25 minutes", () => {
  const a = around(-73.07, 42.62); // Savoy State Forest area
  assert.equal(nearestOf(a, "grocery"), null);
});

test("address parsing, normalisation and two-letter shards", () => {
  assert.deepEqual(parseQuery("153 Hemenway Street, Boston"), { num: "153", street: "Hemenway Street", city: "boston" });
  assert.equal(normalise("Massachusetts Avenue"), "massachusetts ave");
  assert.deepEqual(shardsFor("Hemenway"), ["he"]);
  assert.deepEqual(shardsFor("1st St"), ["0"]);
  assert.deepEqual(shardsFor("N Main St").sort(), ["nm", "no"]);
});

const shard = (k: string) => json(`addr/${k}.json`);
test("finds real addresses statewide and falls back to the nearest number", () => {
  assert.match(search(shard("he"), "153 hemenway st")[0].label, /^153 Hemenway St, Boston/);
  assert.match(search(shard("he"), "99999 hemenway st, boston")[0].label, /nearest to 99999/);
  // ambiguous street: the town after a comma, or the map position, decides
  assert.match(search(shard("ma"), "1 main st, northampton")[0].label, /Northampton/);
  assert.match(search(shard("ma"), "1 main st", 7, [-72.63, 42.32])[0].label, /Northampton|Florence|Hatfield|Easthampton|Hadley/);
});

test("percentile handles ties and the ends of the table", () => {
  const q = [0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20, 30, 50];
  assert.equal(percentile(0, q), 10);
  assert.equal(percentile(-1, q), 0);
  assert.equal(percentile(99, q), 100);
  assert.equal(percentile(4, q), 50);
});

test("Central Square reads as lively vs. other Cambridge homes, with walk-level and town crime", () => {
  const a = around(-71.1036, 42.3655);
  const r = computeHood(hood, { dist: a.w.dist, vibe: a.vibe, crime: [], parks: 5, town: a.town[0], county: a.town[1] });
  assert.equal(r.compareWith, "Cambridge");
  assert.ok(r.vibe.nightlife.pct >= 80, `nightlife pct ${r.vibe.nightlife.pct}`);
  assert.match(describe(r).join(" "), /Lively at night/);
  assert.ok(r.townCrime && r.townCrime.ok && r.townCrime.person > 0);
});

test("small towns are compared with their county", () => {
  const a = around(-72.63, 42.319); // Northampton
  const r = computeHood(hood, { dist: a.w.dist, vibe: a.vibe, crime: [], parks: 1, town: a.town[0], county: a.town[1] });
  assert.equal(r.compareWith, "Hampshire County");
});

test("incomplete FBI years are flagged, not ranked", () => {
  const w = hood.town_crime.towns["Worcester"];
  assert.equal(w.ok, false);
  assert.equal(w.pct_person, null);
});

test("no business-registry records leak into grocery anywhere", () => {
  for (const id of meta.tiles.slice(0, 1069)) {
    const bad = json(`t/${id}.json`).places.filter((p: any) => p[0] === "grocery" && /\b(inc|llc)\.?$|office|wholesale/i.test(p[1]));
    assert.deepEqual(bad, [], `tile ${id}`);
  }
});

test("an address can leave by its front door, not just the nearest parking aisle", () => {
  // 150 Main St, Northampton: the nearest node is a parking aisle behind the building
  const [lon, lat] = [-72.63055, 42.31817];
  const a = around(lon, lat);
  const eps = entryPoints(a.g, lon, lat);
  assert.ok(eps.length >= 2);
  const multi = walkFrom(a.g, eps, 0, 2000);
  const cvs = a.places.filter((p: any) => p[0] === "pharmacy" && p[1] === "CVS")
    .sort((p: any, q: any) => metres(lon, lat, p[2], p[3]) - metres(lon, lat, q[2], q[3]))[0];
  const one = (a.w.dist[cvs[4]] + cvs[5]) / 80, many = (multi.dist[cvs[4]] + cvs[5]) / 80;
  assert.ok(many < one - 1.5, `multi-entry ${many.toFixed(1)} vs single ${one.toFixed(1)} min`);
});

test("nearest police station is a real station, not the academy or a union", () => {
  const r = nearestOf(around(-71.0937, 42.3795), "police"); // Union Square, Somerville
  assert.match(r.name, /Somerville Police/);
  assert.ok(r.min <= 15, `${r.min.toFixed(1)} min`);
  for (const id of meta.tiles) for (const p of json(`t/${id}.json`).places)
    if (p[0] === "police") assert.doesNotMatch(p[1], /academy|union|foundation|sheriff|hotline|mystic falls/i);
});

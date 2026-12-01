import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseGraph, nearestNode, walkFrom, pathTo, metres } from "../src/graph.ts";
import { search, shardFor, parseQuery, normalise } from "../src/geocode.ts";

const buf = gunzipSync(readFileSync(new URL("../public/data/graph.bin.gz", import.meta.url)));
const g = parseGraph(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const shard = (k: string) => JSON.parse(readFileSync(new URL(`../public/data/addr/${k}.json`, import.meta.url), "utf8"));

test("graph parses with sane sizes", () => {
  assert.ok(g.n > 100_000);
  assert.equal(g.off[g.n], g.to.length);
});

test("network distance is never shorter than straight-line distance", () => {
  const a = nearestNode(g, -71.0886, 42.3398)!;   // Northeastern
  const b = nearestNode(g, -71.0598, 42.3554)!;   // Downtown Crossing
  const w = walkFrom(g, a.node, 0, 6000);
  const crow = metres(g.lon[a.node], g.lat[a.node], g.lon[b.node], g.lat[b.node]);
  assert.ok(w.dist[b.node] >= crow, "walk >= crow");
  assert.ok(w.dist[b.node] < crow * 1.6, `detour factor sane: ${w.dist[b.node]} vs ${crow}`);
  const path = pathTo(g, w, b.node);
  assert.deepEqual(path[0], [g.lon[a.node], g.lat[a.node]]);
});

test("Dijkstra respects the cutoff", () => {
  const a = nearestNode(g, -71.0886, 42.3398)!;
  const w = walkFrom(g, a.node, 0, 800);
  let reached = 0;
  for (let i = 0; i < g.n; i++) if (isFinite(w.dist[i])) reached++;
  assert.ok(reached > 100 && reached < g.n / 4);
});

test("nearestNode returns null far outside the area", () => {
  assert.equal(nearestNode(g, -72.5, 42.1), null);
});

test("address parsing and normalisation", () => {
  assert.deepEqual(parseQuery("153 Hemenway Street, Boston"), { num: "153", street: "Hemenway Street", city: "boston" });
  assert.equal(normalise("Massachusetts Avenue"), "massachusetts ave");
  assert.equal(shardFor("Hemenway"), "h");
  assert.equal(shardFor("1st St"), "0");
});

test("finds a real address and falls back to the nearest number", () => {
  const h = shard("h");
  const [hit] = search(h, "153 hemenway st");
  assert.match(hit.label, /^153 Hemenway St, Boston/);
  const [approx] = search(h, "99999 hemenway st");
  assert.match(approx.label, /nearest to 99999/);
});

// Ground truth from local knowledge: the nearest T stop to these homes, and a sane walk time.
const places = JSON.parse(readFileSync(new URL("../public/data/places.json", import.meta.url), "utf8"));
function nearestOf(bucket: string, lon: number, lat: number) {
  const s = nearestNode(g, lon, lat)!;
  const w = walkFrom(g, s.node, s.dist, 2400);
  let best: { name: string; min: number } | null = null;
  for (const p of places) {
    if (p[0] !== bucket || !isFinite(w.dist[p[4]])) continue;
    const min = (w.dist[p[4]] + p[5]) / 80;
    if (!best || min < best.min) best = { name: p[1], min };
  }
  return best!;
}
for (const [label, lon, lat, station, maxMin] of [
  ["49 Savin Hill Ave", -71.05646, 42.31272, /Savin Hill/, 8],
  ["360 Huntington Ave", -71.08889, 42.34006, /Northeastern/, 5],
  ["Harvard Yard", -71.1167, 42.3744, /Harvard/, 6],
  ["Kendall Square", -71.0868, 42.3626, /Kendall/, 4],
] as const) {
  test(`nearest T to ${label} is ${station}`, () => {
    const r = nearestOf("transit", lon, lat);
    assert.match(r.name, station);
    assert.ok(r.min <= maxMin, `${r.min.toFixed(1)} min`);
  });
}

test("no business-registry records leak into grocery", () => {
  const bad = places.filter((p: any) => p[0] === "grocery" && /\b(inc|llc)\.?$|office|wholesale/i.test(p[1]));
  assert.deepEqual(bad, []);
});

import { percentile, cityOf, computeHood, describe } from "../src/hood.ts";
const hood = JSON.parse(readFileSync(new URL("../public/data/hood.json", import.meta.url), "utf8"));

test("percentile handles ties and the ends of the table", () => {
  const q = [0, 0, 0, 0, 0, 1, 1, 2, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20, 30, 50];
  assert.equal(percentile(0, q), 10);   // 0–20th percentile all share 0 -> middle of the tie
  assert.equal(percentile(-1, q), 0);
  assert.equal(percentile(99, q), 100);
  assert.equal(percentile(4, q), 50);
  assert.ok(percentile(9, q) > 70 && percentile(9, q) < 75);
});

test("city boundaries from Overture divisions", () => {
  assert.equal(cityOf(hood, -71.1167, 42.3744), "Cambridge");   // Harvard Yard
  assert.equal(cityOf(hood, -71.0995, 42.3876), "Somerville");  // Union Square
  assert.equal(cityOf(hood, -71.0589, 42.3601), "Boston");      // City Hall
  assert.equal(cityOf(hood, -71.1212, 42.3420), "Brookline");   // Coolidge Corner
});

test("Central Square reads as lively, and crime is compared within Cambridge", () => {
  const s = nearestNode(g, -71.1036, 42.3655)!;
  const w = walkFrom(g, s.node, s.dist, 2000);
  const r = computeHood(hood, w.dist, 5, -71.1036, 42.3655);
  assert.equal(r.city, "Cambridge");
  assert.ok(r.vibe.nightlife.pct >= 80, `nightlife pct ${r.vibe.nightlife.pct}`);
  assert.ok(r.crime && r.crime.person.n > 0);
  assert.match(describe(r).join(" "), /Lively at night/);
});

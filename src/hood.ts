// "What it's like to live there": neighbourhood character from Overture places, and reported crime
// from city police open data. Every count is shown as a percentile against real sampled homes
// (built by scripts/04_neighbourhood.py), because "14 bars" means nothing without a baseline.

export interface HoodData {
  radius_m: number;
  vibe_groups: string[];
  vibe: number[];                       // flat [group, node, ...]
  crime_kinds: string[];
  crime: Record<string, number[]>;      // city -> flat [kind, node, ...]
  crime_meta: { fetched: string; since: string; counts: Record<string, number> };
  base: { vibe: Record<string, number[]>; crime: Record<string, Record<string, number[]>> };
  cities: Record<string, { type: "Polygon" | "MultiPolygon"; coordinates: any }>;
}

export interface HoodResult {
  city: string | null;
  vibe: Record<string, { n: number; pct: number }>;
  crime: Record<string, { n: number; pct: number }> | null;
}

/** Where `v` falls in a 0,5,…,100 quantile table, as 0–100. */
export function percentile(v: number, q: number[]): number {
  const step = 100 / (q.length - 1);
  // ties first: many homes share the same count (often 0), so take the middle of the tied range
  let lo = 0, hi = q.length - 1;
  while (lo < q.length && q[lo] < v) lo++;
  while (hi >= 0 && q[hi] > v) hi--;
  if (lo <= hi) return ((lo + hi) / 2) * step;
  if (hi < 0) return 0;
  if (lo >= q.length) return 100;
  const t = (v - q[hi]) / (q[lo] - q[hi]); // q[hi] < v < q[lo]
  return (hi + t) * step;
}

function inRing(x: number, y: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const inPolygon = (x: number, y: number, poly: number[][][]) =>
  inRing(x, y, poly[0]) && !poly.slice(1).some((hole) => inRing(x, y, hole));

export function cityOf(d: HoodData, lon: number, lat: number): string | null {
  for (const [name, g] of Object.entries(d.cities)) {
    const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
    if (polys.some((p: number[][][]) => inPolygon(lon, lat, p))) return name;
  }
  return null;
}

export function computeHood(d: HoodData, dist: Float64Array, parksWithin: number, lon: number, lat: number): HoodResult {
  const R = d.radius_m;
  const counts = new Array(d.vibe_groups.length).fill(0);
  for (let i = 0; i < d.vibe.length; i += 2) if (dist[d.vibe[i + 1]] <= R) counts[d.vibe[i]]++;
  const vibe: HoodResult["vibe"] = {};
  d.vibe_groups.forEach((g, i) => (vibe[g] = { n: counts[i], pct: percentile(counts[i], d.base.vibe[g]) }));
  vibe.parks = { n: parksWithin, pct: percentile(parksWithin, d.base.vibe.parks) };

  const city = cityOf(d, lon, lat);
  let crime: HoodResult["crime"] = null;
  const pts = city ? d.crime[city] : undefined;
  if (city && pts && d.base.crime[city]) {
    const cc = new Array(d.crime_kinds.length).fill(0);
    for (let i = 0; i < pts.length; i += 2) if (dist[pts[i + 1]] <= R) cc[pts[i]]++;
    crime = {};
    d.crime_kinds.forEach((k, i) => (crime![k] = { n: cc[i], pct: percentile(cc[i], d.base.crime[city][k]) }));
  }
  return { city, vibe, crime };
}

/** Plain-English one-liners, strongest signals first. Only says something when it's distinctive. */
export function describe(r: HoodResult): string[] {
  const v = r.vibe, out: [number, string][] = [];
  const hi = (k: string, t = 80) => v[k] && v[k].pct >= t;
  const lo = (k: string, t = 20) => v[k] && v[k].pct <= t;
  if (hi("nightlife")) out.push([v.nightlife.pct, "Lively at night: expect noise"]);
  else if (lo("nightlife")) out.push([100 - v.nightlife.pct, "Quiet at night"]);
  if (hi("students")) out.push([v.students.pct, "Student area"]);
  if (hi("family", 75)) out.push([v.family.pct, "Family-friendly"]);
  if (hi("arts")) out.push([v.arts.pct, "Arts & culture nearby"]);
  if (hi("dining")) out.push([v.dining.pct, "Great for eating out"]);
  else if (lo("dining")) out.push([100 - v.dining.pct, "Few places to eat out"]);
  if (hi("shops")) out.push([v.shops.pct, "Busy shopping streets"]);
  else if (lo("shops", 15)) out.push([100 - v.shops.pct, "Residential, few shops"]);
  if (hi("parks")) out.push([v.parks.pct, "Lots of green space"]);
  else if (lo("parks", 15)) out.push([100 - v.parks.pct, "Little green space"]);
  out.sort((a, b) => b[0] - a[0]);
  return out.length ? out.slice(0, 3).map((x) => x[1]) : ["A fairly typical mix for the area"];
}

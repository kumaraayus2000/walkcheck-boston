// "What it's like to live there": neighbourhood character from Overture places, and reported crime
// from police open data. Every count is shown as a percentile against real sampled homes
// (built by scripts/04_neighbourhood.py), because "14 bars" means nothing without a baseline.

type Q = number[]; // quantiles at 0, 5, …, 100
export interface TownRate { pop: number; months: number; ok: boolean; person: number; property: number; pct_person: number | null; pct_property: number | null }
export interface HoodData {
  radius_m: number;
  vibe_groups: string[];
  crime_kinds: string[];
  crime_tiles: number[];
  crime_meta: { fetched: string; since: string; counts: Record<string, number> };
  base: { vibe: Record<string, Record<string, Q | null>>; crime: Record<string, Record<string, Q>> };
  town_crime: { year: number; source: string; towns_with_full_year: number; towns: Record<string, TownRate> };
}

export interface HoodInput {
  dist: Float64Array;   // walk distances from the home (metres)
  vibe: number[];       // flat [group, node, ...] in the home's graph
  crime: number[];      // flat [kind, node, ...] walk-level incidents in the home's graph
  parks: number;        // distinct parks within the radius
  town: string | null;
  county: string | null;
}

export interface HoodResult {
  town: string | null;
  compareWith: string;                                   // "Cambridge" or "Berkshire County"
  vibe: Record<string, { n: number; pct: number }>;
  walkCrime: Record<string, { n: number; pct: number }> | null;
  townCrime: TownRate | null;
}

/** Where `v` falls in a 0,5,…,100 quantile table, as 0–100. */
export function percentile(v: number, q: Q): number {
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

export function computeHood(d: HoodData, x: HoodInput): HoodResult {
  const R = d.radius_m;
  // big towns are compared with themselves, everywhere else with the county
  const townBase = x.town ? d.base.vibe["town:" + x.town] : undefined;
  const base = townBase ?? (x.county ? d.base.vibe["county:" + x.county] : undefined);
  const compareWith = townBase ? x.town! : x.county ? `${x.county} County` : "Massachusetts";

  const counts = new Array(d.vibe_groups.length).fill(0);
  for (let i = 0; i < x.vibe.length; i += 2) if (x.dist[x.vibe[i + 1]] <= R) counts[x.vibe[i]]++;
  const vibe: HoodResult["vibe"] = {};
  const pct = (k: string, n: number) => (base && base[k] ? percentile(n, base[k]!) : 50);
  d.vibe_groups.forEach((g, i) => (vibe[g] = { n: counts[i], pct: pct(g, counts[i]) }));
  vibe.parks = { n: x.parks, pct: pct("parks", x.parks) };

  let walkCrime: HoodResult["walkCrime"] = null;
  const cb = x.town ? d.base.crime[x.town] : undefined;
  if (cb) {
    const cc = new Array(d.crime_kinds.length).fill(0);
    for (let i = 0; i < x.crime.length; i += 2) if (x.dist[x.crime[i + 1]] <= R) cc[x.crime[i]]++;
    walkCrime = {};
    d.crime_kinds.forEach((k, i) => (walkCrime![k] = { n: cc[i], pct: percentile(cc[i], cb[k]) }));
  }
  const townCrime = (x.town && d.town_crime.towns[x.town]) || null;
  return { town: x.town, compareWith, vibe, walkCrime, townCrime };
}

/** Plain-English one-liners, strongest signals first. Only says something when it's distinctive. */
export function describe(r: HoodResult): string[] {
  const v = r.vibe, out: [number, string][] = [];
  const hi = (k: string, t = 80) => v[k] && v[k].pct >= t && v[k].n > 0;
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

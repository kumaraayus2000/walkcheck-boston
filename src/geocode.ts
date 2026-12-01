// Offline address search over Overture addresses (sharded by first letter of street name).

export type Street = [name: string, city: string, nums: [num: string, lon: number, lat: number][]];
export interface Hit { label: string; lon: number; lat: number }

const WORDS: Record<string, string> = {
  street: "st", avenue: "ave", av: "ave", road: "rd", place: "pl", terrace: "ter", court: "ct",
  square: "sq", boulevard: "blvd", drive: "dr", parkway: "pkwy", highway: "hwy", lane: "ln",
  circle: "cir", mount: "mt", saint: "st", north: "n", south: "s", east: "e", west: "w",
};

export function normalise(s: string): string {
  return s.toLowerCase().replace(/[.,'#]/g, " ").split(/\s+/).filter(Boolean)
    .map((w) => WORDS[w] ?? w).join(" ");
}

export function shardFor(streetQuery: string): string {
  const c = normalise(streetQuery).replace(/[^a-z0-9]/g, "")[0] ?? "";
  return /\d/.test(c) ? "0" : c;
}

export function parseQuery(q: string): { num: string | null; street: string; city: string } {
  const [main, city = ""] = q.split(",", 2);
  const m = main.trim().match(/^(\d+[a-z]?(?:-\d+[a-z]?)?)\s+(.*)$/i);
  return m ? { num: m[1].toUpperCase(), street: m[2], city: normalise(city) }
           : { num: null, street: main.trim(), city: normalise(city) };
}

const numVal = (s: string) => parseInt(s, 10) || 0;

/** Rank street + number matches from one shard. */
export function search(shard: Street[], q: string, limit = 7): Hit[] {
  const { num, street, city } = parseQuery(q);
  const sq = normalise(street);
  if (sq.length < 2) return [];
  const qTokens = sq.split(" ");
  const hits: { h: Hit; score: number }[] = [];
  for (const [name, c, nums] of shard) {
    const nn = normalise(name);
    const tokens = nn.split(" ");
    // every query token must prefix-match the street token in the same position
    if (!qTokens.every((t, i) => tokens[i]?.startsWith(t))) continue;
    if (city && !normalise(c).startsWith(city)) continue;
    const exactName = nn === sq ? 0 : 1;
    if (num) {
      const exact = nums.find((n) => n[0] === num);
      if (exact) {
        hits.push({ h: { label: `${exact[0]} ${name}, ${c}`, lon: exact[1], lat: exact[2] }, score: exactName });
      } else {
        // closest house number on that street, flagged as approximate
        let best = nums[0];
        for (const n of nums) if (Math.abs(numVal(n[0]) - numVal(num)) < Math.abs(numVal(best[0]) - numVal(num))) best = n;
        hits.push({ h: { label: `${best[0]} ${name}, ${c} (nearest to ${num})`, lon: best[1], lat: best[2] }, score: 2 + exactName });
      }
    } else {
      const mid = nums[Math.floor(nums.length / 2)];
      hits.push({ h: { label: `${name}, ${c}`, lon: mid[1], lat: mid[2] }, score: exactName });
    }
  }
  hits.sort((a, b) => a.score - b.score || a.h.label.length - b.h.label.length);
  return hits.slice(0, limit).map((x) => x.h);
}

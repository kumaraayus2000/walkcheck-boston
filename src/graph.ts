// Walking network built from Overture transportation segments, served as tiles (see scripts/02_build.py).
// Pure logic, no DOM, so it can be unit-tested in Node.

export const WALK_M_PER_MIN = 80; // 4.8 km/h, a typical adult walking pace

export interface Graph {
  n: number;
  lon: Float64Array;
  lat: Float64Array;
  town: Uint16Array; // index into towns.json, 65535 = outside Massachusetts
  off: Uint32Array;  // CSR offsets, length n+1
  to: Uint32Array;
  w: Float32Array;   // metres
  grid: Map<number, number[]>;
  /** global node id (tile << 20 | index) -> index in this graph, or -1 if that tile isn't loaded */
  local: (gid: number) => number;
}

/** One tile of the walking network, as written by scripts/02_build.py. */
export interface Tile {
  id: number; n: number;
  lon: Int32Array; lat: Int32Array; town: Uint16Array;
  eu: Uint32Array; ev: Uint32Array; ew: Uint16Array; // edge start (index in tile), end (global id), decimetres
}

export function parseTile(buf: ArrayBuffer): Tile {
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x31544357) throw new Error("not a walkcheck tile"); // "WCT1"
  const id = dv.getUint32(4, true), n = dv.getUint32(8, true), m = dv.getUint32(12, true);
  let p = 16;
  const take = <T>(C: new (b: ArrayBuffer) => T, bytes: number) => { const a = new C(buf.slice(p, p + bytes)); p += bytes; return a; };
  return {
    id, n,
    lon: take(Int32Array, 4 * n), lat: take(Int32Array, 4 * n), town: take(Uint16Array, 2 * n),
    eu: take(Uint32Array, 4 * m), ev: take(Uint32Array, 4 * m), ew: take(Uint16Array, 2 * m),
  };
}

const CELL = 0.002; // degrees, ~170 m
const cellKey = (lon: number, lat: number) =>
  Math.floor(lon / CELL) * 100000 + Math.floor(lat / CELL);

/** Stitch tiles into one routable graph. Edges whose far end is in a tile we didn't load are dropped. */
export function buildGraph(tiles: Tile[]): Graph {
  const tileOff = new Map<number, number>();
  let n = 0;
  for (const t of tiles) { tileOff.set(t.id, n); n += t.n; }
  const local = (gid: number) => {
    const o = tileOff.get(gid >>> 20);
    return o === undefined ? -1 : o + (gid & 0xfffff);
  };
  const lon = new Float64Array(n), lat = new Float64Array(n), town = new Uint16Array(n);
  const eu: number[] = [], ev: number[] = [], ew: number[] = [];
  for (const t of tiles) {
    const o = tileOff.get(t.id)!;
    for (let i = 0; i < t.n; i++) { lon[o + i] = t.lon[i] / 1e6; lat[o + i] = t.lat[i] / 1e6; town[o + i] = t.town[i]; }
    for (let e = 0; e < t.eu.length; e++) {
      const v = local(t.ev[e]);
      if (v >= 0) { eu.push(o + t.eu[e]); ev.push(v); ew.push(t.ew[e] / 10); }
    }
  }
  const m = eu.length;
  const off = new Uint32Array(n + 1);
  for (let e = 0; e < m; e++) { off[eu[e] + 1]++; off[ev[e] + 1]++; }
  for (let i = 0; i < n; i++) off[i + 1] += off[i];
  const fill = off.slice(0, n);
  const to = new Uint32Array(2 * m), w = new Float32Array(2 * m);
  for (let e = 0; e < m; e++) {
    const a = eu[e], b = ev[e];
    to[fill[a]] = b; w[fill[a]++] = ew[e];
    to[fill[b]] = a; w[fill[b]++] = ew[e];
  }
  const grid = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const k = cellKey(lon[i], lat[i]);
    let arr = grid.get(k);
    if (!arr) grid.set(k, (arr = []));
    arr.push(i);
  }
  return { n, lon, lat, town, off, to, w, grid, local };
}

export interface GridSpec { x0: number; y0: number; w: number; h: number; nx: number }

/** Tile ids whose area intersects a square of ±radius metres around a point (≤4 for our tile size). */
export function tilesAround(g: GridSpec, lon: number, lat: number, radiusM: number): number[] {
  const dLat = radiusM / 111320, dLon = radiusM / (111320 * Math.cos((lat * Math.PI) / 180));
  const x1 = Math.floor((lon - dLon - g.x0) / g.w), x2 = Math.floor((lon + dLon - g.x0) / g.w);
  const y1 = Math.floor((lat - dLat - g.y0) / g.h), y2 = Math.floor((lat + dLat - g.y0) / g.h);
  const out: number[] = [];
  for (let y = y1; y <= y2; y++) for (let x = x1; x <= x2; x++) out.push(y * g.nx + x);
  return out;
}

const M_LAT = 111320, M_LON = 111320 * Math.cos((42.2 * Math.PI) / 180);
export const metres = (lon1: number, lat1: number, lon2: number, lat2: number) =>
  Math.hypot((lon2 - lon1) * M_LON, (lat2 - lat1) * M_LAT);

/** Nearest network node to a point, or null if nothing within ~500 m. */
export function nearestNode(g: Graph, lon: number, lat: number): { node: number; dist: number } | null {
  const cx = Math.floor(lon / CELL), cy = Math.floor(lat / CELL);
  let best = -1, bestD = Infinity;
  for (let r = 0; r <= 2; r++) {
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
      const cell = g.grid.get((cx + dx) * 100000 + (cy + dy));
      if (!cell) continue;
      for (const i of cell) {
        const d = metres(lon, lat, g.lon[i], g.lat[i]);
        if (d < bestD) { bestD = d; best = i; }
      }
    }
    if (best >= 0 && bestD < r * CELL * M_LAT) break; // nothing in an outer ring can be closer
  }
  return best < 0 ? null : { node: best, dist: bestD };
}

/**
 * Entry points for an address: the nearest network node, plus other nodes not much farther away that
 * aren't just neighbours along the same line. An address point inside a building often snaps to a
 * parking aisle behind it; offering the front sidewalk too stops routes from starting with a loop.
 */
export function entryPoints(g: Graph, lon: number, lat: number, slack = 35, k = 5): { node: number; dist: number }[] {
  const first = nearestNode(g, lon, lat);
  if (!first) return [];
  const cx = Math.floor(lon / CELL), cy = Math.floor(lat / CELL);
  const cand: { node: number; dist: number }[] = [];
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    for (const i of g.grid.get((cx + dx) * 100000 + (cy + dy)) ?? []) {
      const d = metres(lon, lat, g.lon[i], g.lat[i]);
      if (d <= first.dist + slack) cand.push({ node: i, dist: d });
    }
  }
  cand.sort((a, b) => a.dist - b.dist);
  const out: { node: number; dist: number }[] = [];
  for (const c of cand) {
    // skip candidates within 12 m of one we already have (same stretch of path)
    if (out.some((o) => metres(g.lon[o.node], g.lat[o.node], g.lon[c.node], g.lat[c.node]) < 12)) continue;
    out.push(c);
    if (out.length >= k) break;
  }
  return out;
}

export interface Walk { dist: Float64Array; prev: Int32Array; origin: number; offset: number }

/** Dijkstra from one node, stopping once every frontier node is beyond maxMetres. */
export function walkFrom(g: Graph, origin: number | { node: number; dist: number }[], offset: number, maxMetres: number): Walk {
  // several entry points = a building with a front door and a back door: the walk leaves by whichever is faster
  const sources = typeof origin === "number" ? [{ node: origin, dist: offset }] : origin;
  const dist = new Float64Array(g.n).fill(Infinity); // f64: f32 rounding would make "d > dist[u]" skip valid pops
  const prev = new Int32Array(g.n).fill(-1);
  // binary heap of (dist, node)
  const hd: number[] = [], hn: number[] = [];
  const push = (d: number, v: number) => {
    let i = hd.length; hd.push(d); hn.push(v);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hd[p] <= d) break;
      hd[i] = hd[p]; hn[i] = hn[p]; i = p;
    }
    hd[i] = d; hn[i] = v;
  };
  const pop = (): [number, number] => {
    const d0 = hd[0], v0 = hn[0];
    const d = hd.pop()!, v = hn.pop()!;
    if (hd.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= hd.length) break;
        if (c + 1 < hd.length && hd[c + 1] < hd[c]) c++;
        if (hd[c] >= d) break;
        hd[i] = hd[c]; hn[i] = hn[c]; i = c;
      }
      hd[i] = d; hn[i] = v;
    }
    return [d0, v0];
  };
  for (const s of sources) if (s.dist < dist[s.node]) { dist[s.node] = s.dist; push(s.dist, s.node); }
  while (hd.length) {
    const [d, u] = pop();
    if (d > dist[u]) continue;
    if (d > maxMetres) break;
    for (let k = g.off[u]; k < g.off[u + 1]; k++) {
      const v = g.to[k], nd = d + g.w[k];
      if (nd < dist[v]) { dist[v] = nd; prev[v] = u; push(nd, v); }
    }
  }
  return { dist, prev, origin: sources[0].node, offset: sources[0].dist };
}

export function pathTo(g: Graph, walk: Walk, node: number): [number, number][] {
  const out: [number, number][] = [];
  if (!isFinite(walk.dist[node])) return out;
  for (let v = node; v !== -1; v = walk.prev[v]) out.push([g.lon[v], g.lat[v]]);
  return out.reverse();
}

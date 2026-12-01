// Walking network built from Overture transportation segments (see scripts/02_build.py).
// Pure logic, no DOM, so it can be unit-tested in Node.

export const WALK_M_PER_MIN = 80; // 4.8 km/h, a typical adult walking pace

export interface Graph {
  n: number;
  lon: Float64Array;
  lat: Float64Array;
  off: Uint32Array;  // CSR offsets, length n+1
  to: Uint32Array;
  w: Float32Array;   // metres
  grid: Map<number, number[]>;
}

const CELL = 0.002; // degrees, ~170 m
const cellKey = (lon: number, lat: number) =>
  Math.floor(lon / CELL) * 100000 + Math.floor(lat / CELL);

export function parseGraph(buf: ArrayBuffer): Graph {
  const dv = new DataView(buf);
  const n = dv.getUint32(0, true), m = dv.getUint32(4, true);
  let p = 8;
  const i32 = (len: number) => { const a = new Int32Array(buf.slice(p, p + len * 4)); p += len * 4; return a; };
  const u32 = (len: number) => { const a = new Uint32Array(buf.slice(p, p + len * 4)); p += len * 4; return a; };
  const lonI = i32(n), latI = i32(n);
  const eu = u32(m), ev = u32(m);
  const ew = new Uint16Array(buf.slice(p, p + m * 2));

  const lon = new Float64Array(n), lat = new Float64Array(n);
  for (let i = 0; i < n; i++) { lon[i] = lonI[i] / 1e6; lat[i] = latI[i] / 1e6; }

  // undirected CSR
  const deg = new Uint32Array(n + 1);
  for (let e = 0; e < m; e++) { deg[eu[e]]++; deg[ev[e]]++; }
  const off = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) off[i + 1] = off[i] + deg[i];
  const fill = off.slice(0, n);
  const to = new Uint32Array(2 * m), w = new Float32Array(2 * m);
  for (let e = 0; e < m; e++) {
    const a = eu[e], b = ev[e], len = ew[e] / 10;
    to[fill[a]] = b; w[fill[a]++] = len;
    to[fill[b]] = a; w[fill[b]++] = len;
  }

  const grid = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const k = cellKey(lon[i], lat[i]);
    let arr = grid.get(k);
    if (!arr) grid.set(k, (arr = []));
    arr.push(i);
  }
  return { n, lon, lat, off, to, w, grid };
}

const M_LAT = 111320, M_LON = 111320 * Math.cos((42.35 * Math.PI) / 180);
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

export interface Walk { dist: Float64Array; prev: Int32Array; origin: number; offset: number }

/** Dijkstra from one node, stopping once every frontier node is beyond maxMetres. */
export function walkFrom(g: Graph, origin: number, offset: number, maxMetres: number): Walk {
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
  dist[origin] = offset;
  push(offset, origin);
  while (hd.length) {
    const [d, u] = pop();
    if (d > dist[u]) continue;
    if (d > maxMetres) break;
    for (let k = g.off[u]; k < g.off[u + 1]; k++) {
      const v = g.to[k], nd = d + g.w[k];
      if (nd < dist[v]) { dist[v] = nd; prev[v] = u; push(nd, v); }
    }
  }
  return { dist, prev, origin, offset };
}

export function pathTo(g: Graph, walk: Walk, node: number): [number, number][] {
  const out: [number, number][] = [];
  if (!isFinite(walk.dist[node])) return out;
  for (let v = node; v !== -1; v = walk.prev[v]) out.push([g.lon[v], g.lat[v]]);
  return out.reverse();
}

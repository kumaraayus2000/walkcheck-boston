"""Load the committed walking-network tiles (public/data/t/*.bin.gz) back into one graph.

Used by 04_neighbourhood.py so the weekly crime refresh (GitHub Action) works from what's in the repo,
without re-downloading Overture. Mirrors the format written by 02_build.py and read by src/tiles.ts.
"""
import glob, gzip, heapq, json, math, os, struct
import numpy as np
from scipy.sparse import csr_matrix
from scipy.spatial import cKDTree

ROOT = os.path.join(os.path.dirname(__file__), "..")
DATA = os.path.join(ROOT, "public", "data")
M_LAT = 111_320.0
M_LON = 111_320.0 * math.cos(math.radians(42.2))


class TileGraph:
    def __init__(self):
        lons, lats, towns, gids, eus, evs, ews = [], [], [], [], [], [], []
        paths = glob.glob(os.path.join(DATA, "t", "*.bin.gz"))
        for path in sorted(paths, key=lambda p: int(os.path.basename(p).split(".")[0])):
            b = gzip.open(path).read()
            assert b[:4] == b"WCT1"
            t, n, m = struct.unpack_from("<III", b, 4)
            p = 16
            lons.append(np.frombuffer(b, "<i4", n, p) / 1e6); p += 4 * n
            lats.append(np.frombuffer(b, "<i4", n, p) / 1e6); p += 4 * n
            towns.append(np.frombuffer(b, "<u2", n, p)); p += 2 * n
            u = np.frombuffer(b, "<u4", m, p).astype(np.int64); p += 4 * m
            eus.append((t << 20) | u)
            evs.append(np.frombuffer(b, "<u4", m, p).astype(np.int64)); p += 4 * m
            ews.append(np.frombuffer(b, "<u2", m, p) / 10)
            gids.append((t << 20) | np.arange(n, dtype=np.int64))
        self.lon, self.lat = np.concatenate(lons), np.concatenate(lats)
        self.town = np.concatenate(towns).astype(np.int64)
        self.gid = np.concatenate(gids)               # sorted ascending by construction
        assert np.all(np.diff(self.gid) > 0)
        u, v, w = self.index(np.concatenate(eus)), self.index(np.concatenate(evs)), np.concatenate(ews)
        n = len(self.gid)
        self.csr = csr_matrix((np.concatenate([w, w]), (np.concatenate([u, v]), np.concatenate([v, u]))), shape=(n, n))
        self.kd = cKDTree(np.column_stack([self.lon * M_LON, self.lat * M_LAT]))
        self.n = n

    def index(self, gids):
        """global id -> row index"""
        return np.searchsorted(self.gid, gids)

    def snap(self, lons, lats, max_m):
        d, i = self.kd.query(np.column_stack([np.asarray(lons) * M_LON, np.asarray(lats) * M_LAT]))
        return np.where(d <= max_m, i, -1), d

    def reach(self, src, limit):
        """indices of nodes within `limit` metres of node `src` (plain Dijkstra, small radius)."""
        indptr, indices, data = self.csr.indptr, self.csr.indices, self.csr.data
        dist = {src: 0.0}
        heap = [(0.0, src)]
        done = []
        while heap:
            d, u = heapq.heappop(heap)
            if d > dist.get(u, math.inf):
                continue
            done.append(u)
            for k in range(indptr[u], indptr[u + 1]):
                nd = d + data[k]
                if nd <= limit:
                    v = indices[k]
                    if nd < dist.get(v, math.inf):
                        dist[v] = nd
                        heapq.heappush(heap, (nd, v))
        return done


def load_tile_json(tile_id):
    return json.load(open(os.path.join(DATA, "t", f"{tile_id}.json")))

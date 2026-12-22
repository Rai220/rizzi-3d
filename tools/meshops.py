"""Small numpy mesh toolkit used by build_rizzi.py (skinned triangle meshes)."""
import numpy as np


class Mesh:
    """Skinned triangle soup: P/N/UV/J/W per vertex, T triangles (m,3)."""

    def __init__(self, P, N, UV, J, W, T):
        self.P = np.asarray(P, np.float64)
        self.N = np.asarray(N, np.float64)
        self.UV = np.asarray(UV, np.float64)
        self.J = np.asarray(J, np.int64)
        self.W = np.asarray(W, np.float64)
        self.T = np.asarray(T, np.int64).reshape(-1, 3)

    def copy(self):
        return Mesh(self.P.copy(), self.N.copy(), self.UV.copy(), self.J.copy(), self.W.copy(), self.T.copy())

    # ---------------------------------------------------------------- glTF I/O
    @staticmethod
    def from_prim(g, prim):
        a = prim['attributes']
        m = Mesh(g.acc[a['POSITION']], g.acc[a['NORMAL']], g.acc[a['TEXCOORD_0']],
                 g.acc[a['JOINTS_0']], g.acc[a['WEIGHTS_0']], g.acc[prim['indices']])
        return m.compact()

    def to_prim(self, g, material):
        m = self.compact()
        n = m.N / np.maximum(np.linalg.norm(m.N, axis=1, keepdims=True), 1e-12)
        w = m.W / np.maximum(m.W.sum(1, keepdims=True), 1e-12)
        return {'mode': 4, 'material': material, 'indices': g.add_accessor(m.T.reshape(-1).astype(np.uint32), index=True),
                'attributes': {'POSITION': g.add_accessor(m.P.astype(np.float32)),
                               'NORMAL': g.add_accessor(n.astype(np.float32)),
                               'TEXCOORD_0': g.add_accessor(m.UV.astype(np.float32)),
                               'JOINTS_0': g.add_accessor(m.J.astype(np.uint16)),
                               'WEIGHTS_0': g.add_accessor(w.astype(np.float32))}}

    # ------------------------------------------------------------------ basics
    def compact(self):
        used = np.unique(self.T)
        remap = -np.ones(len(self.P), np.int64)
        remap[used] = np.arange(len(used))
        return Mesh(self.P[used], self.N[used], self.UV[used], self.J[used], self.W[used], remap[self.T])

    def select_tris(self, mask):
        return Mesh(self.P, self.N, self.UV, self.J, self.W, self.T[mask]).compact()

    @staticmethod
    def join(meshes):
        off = 0
        T = []
        for m in meshes:
            T.append(m.T + off)
            off += len(m.P)
        cat = lambda k: np.concatenate([getattr(m, k) for m in meshes])
        return Mesh(cat('P'), cat('N'), cat('UV'), cat('J'), cat('W'), np.concatenate(T))

    def weld_ids(self, tol=1e-5):
        """Group id per vertex: vertices at the same position share an id (UV seams)."""
        key = np.round(self.P / tol).astype(np.int64)
        _, inv = np.unique(key, axis=0, return_inverse=True)
        return inv.reshape(-1)

    def flip(self):
        self.T = self.T[:, ::-1].copy()
        self.N = -self.N
        return self

    def recompute_normals(self, weld=True):
        P, T = self.P, self.T
        fn = np.cross(P[T[:, 1]] - P[T[:, 0]], P[T[:, 2]] - P[T[:, 0]])  # area weighted
        ids = self.weld_ids() if weld else np.arange(len(P))
        acc = np.zeros((ids.max() + 1, 3))
        for k in range(3):
            np.add.at(acc, ids[T[:, k]], fn)
        n = acc[ids]
        self.N = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
        return self

    # ---------------------------------------------------------------- skinning
    def dense_weights(self, njoints):
        D = np.zeros((len(self.P), njoints))
        for k in range(self.J.shape[1]):
            np.add.at(D, (np.arange(len(self.P)), self.J[:, k]), self.W[:, k])
        return D

    @staticmethod
    def sparse_weights(D):
        J = np.argsort(-D, axis=1)[:, :4]
        W = np.take_along_axis(D, J, 1)
        W = W / np.maximum(W.sum(1, keepdims=True), 1e-12)
        J = np.where(W > 0, J, 0)
        return J, W

    # ---------------------------------------------------------------- clipping
    def clip(self, s):
        """Keep the part of the mesh where the per-vertex scalar s > 0 (triangles are split)."""
        s = np.asarray(s, np.float64)
        nj = int(self.J.max()) + 1
        P, N, UV = [self.P], [self.N], [self.UV]
        JJ, WW = [self.J], [self.W]
        newT = []
        cache = {}
        nxt = [len(self.P)]
        extra = {'P': [], 'N': [], 'UV': [], 'J': [], 'W': []}

        def cut(a, b):
            key = (a, b) if a < b else (b, a)
            if key in cache:
                return cache[key]
            t = s[a] / (s[a] - s[b])
            extra['P'].append(self.P[a] * (1 - t) + self.P[b] * t)
            extra['N'].append(self.N[a] * (1 - t) + self.N[b] * t)
            extra['UV'].append(self.UV[a] * (1 - t) + self.UV[b] * t)
            d = {}
            for k in range(4):
                d[self.J[a, k]] = d.get(self.J[a, k], 0) + self.W[a, k] * (1 - t)
                d[self.J[b, k]] = d.get(self.J[b, k], 0) + self.W[b, k] * t
            top = sorted(d.items(), key=lambda kv: -kv[1])[:4]
            top += [(0, 0.0)] * (4 - len(top))
            tot = sum(w for _, w in top)
            extra['J'].append([jj if w > 0 else 0 for jj, w in top])
            extra['W'].append([w / tot for _, w in top])
            cache[key] = nxt[0]
            nxt[0] += 1
            return cache[key]

        inside = s > 0
        for tri in self.T:
            i = inside[tri]
            c = i.sum()
            if c == 3:
                newT.append(tri)
            elif c == 0:
                continue
            else:
                # rotate so that the odd vertex is first
                if c == 1:
                    k = int(np.argmax(i))
                    a, b, cc = tri[k], tri[(k + 1) % 3], tri[(k + 2) % 3]
                    newT.append([a, cut(a, b), cut(a, cc)])
                else:
                    k = int(np.argmin(i))
                    a, b, cc = tri[k], tri[(k + 1) % 3], tri[(k + 2) % 3]
                    ab, ac = cut(a, b), cut(a, cc)
                    newT.append([ab, b, cc])
                    newT.append([ab, cc, ac])
        if extra['P']:
            out = Mesh(np.vstack([self.P, extra['P']]), np.vstack([self.N, extra['N']]), np.vstack([self.UV, extra['UV']]),
                       np.vstack([self.J, extra['J']]), np.vstack([self.W, extra['W']]), np.array(newT).reshape(-1, 3))
        else:
            out = Mesh(self.P, self.N, self.UV, self.J, self.W, np.array(newT).reshape(-1, 3))
        return out.compact()

    # ------------------------------------------------------------- topology
    def boundary_edges(self):
        """Directed boundary edges (a,b) in welded-vertex space, mapped back to real vertex ids."""
        ids = self.weld_ids()
        T = self.T
        e = np.concatenate([T[:, [0, 1]], T[:, [1, 2]], T[:, [2, 0]]])
        we = ids[e]
        key = {}
        for (a, b), (ra, rb) in zip(map(tuple, we), map(tuple, e)):
            key[(a, b)] = (ra, rb)
        return [(ra, rb) for (a, b), (ra, rb) in key.items() if (b, a) not in key and a != b]

    def boundary_loops(self):
        """Ordered boundary chains (lists of vertex ids). Closed loops repeat nothing; open chains too."""
        ids = self.weld_ids()
        edges = self.boundary_edges()
        nxt = {}
        for a, b in edges:
            nxt.setdefault(ids[a], []).append((a, b))
        used = set()
        loops = []
        for a0, b0 in edges:
            if (a0, b0) in used:
                continue
            chain = [a0]
            a, b = a0, b0
            while True:
                used.add((a, b))
                chain.append(b)
                cand = [e for e in nxt.get(ids[b], []) if e not in used]
                if not cand:
                    break
                a, b = cand[0]
            closed = ids[chain[0]] == ids[chain[-1]]
            loops.append((chain[:-1] if closed else chain, closed))
        return loops

    def smooth(self, iters=5, lam=0.5, pin=None, weight=None):
        """Laplacian smoothing in welded space. pin: bool mask of vertices to keep. weight: per-vertex 0..1 amount."""
        ids = self.weld_ids()
        n = ids.max() + 1
        T = ids[self.T]
        e = np.concatenate([T[:, [0, 1]], T[:, [1, 2]], T[:, [2, 0]]])
        e = np.unique(np.concatenate([e, e[:, ::-1]]), axis=0)
        P = np.zeros((n, 3))
        P[ids] = self.P
        amt = np.full(n, lam)
        if weight is not None:
            w = np.zeros(n)
            np.maximum.at(w, ids, weight)
            amt = amt * w
        if pin is not None:
            pinned = np.zeros(n, bool)
            pinned[ids[pin]] = True
            amt[pinned] = 0
        deg = np.bincount(e[:, 0], minlength=n).astype(float)
        for _ in range(iters):
            acc = np.zeros((n, 3))
            np.add.at(acc, e[:, 0], P[e[:, 1]])
            avg = acc / np.maximum(deg, 1)[:, None]
            P = P + (avg - P) * amt[:, None]
        self.P = P[ids]
        return self

    def smooth_scalar(self, f, iters=5):
        ids = self.weld_ids()
        n = ids.max() + 1
        T = ids[self.T]
        e = np.concatenate([T[:, [0, 1]], T[:, [1, 2]], T[:, [2, 0]]])
        e = np.unique(np.concatenate([e, e[:, ::-1]]), axis=0)
        F = np.zeros(n)
        F[ids] = f
        deg = np.bincount(e[:, 0], minlength=n).astype(float)
        for _ in range(iters):
            acc = np.zeros(n)
            np.add.at(acc, e[:, 0], F[e[:, 1]])
            F = 0.5 * F + 0.5 * acc / np.maximum(deg, 1)
        return F[ids]

    def rim(self, depth, direction=None):
        """Strip of faces extruded from every boundary edge by `depth` along -normal (or `direction`).
        Gives clothing shells a visible thickness. Returns a new Mesh (strip only)."""
        edges = self.boundary_edges()
        if not edges:
            return None
        vs = sorted({v for e in edges for v in e})
        idx = {v: i for i, v in enumerate(vs)}
        vs = np.array(vs)
        d = -self.N[vs] if direction is None else np.broadcast_to(direction, (len(vs), 3))
        P2 = self.P[vs] + d * depth
        n = len(vs)
        P = np.vstack([self.P[vs], P2])
        T = []
        for a, b in edges:
            ia, ib = idx[a], idx[b]
            T.append([ib, ia, ia + n])
            T.append([ib, ia + n, ib + n])
        m = Mesh(P, np.vstack([self.N[vs]] * 2), np.vstack([self.UV[vs]] * 2), np.vstack([self.J[vs]] * 2),
                 np.vstack([self.W[vs]] * 2), np.array(T))
        return m


# ------------------------------------------------------------------ generators
def uv_sphere(center, radii, seg=16, rings=10, rot=None):
    """Ellipsoid. Returns (P, N, T)."""
    P, N = [], []
    for r in range(rings + 1):
        th = np.pi * r / rings
        for s in range(seg):
            ph = 2 * np.pi * s / seg
            n = np.array([np.sin(th) * np.cos(ph), np.cos(th), np.sin(th) * np.sin(ph)])
            P.append(n * radii)
            nn = n / np.asarray(radii)
            N.append(nn / np.linalg.norm(nn))
    T = []
    for r in range(rings):
        for s in range(seg):
            a, b = r * seg + s, r * seg + (s + 1) % seg
            c, d = a + seg, b + seg
            if r > 0:
                T.append([a, b, c])
            if r < rings - 1:
                T.append([b, d, c])
    P, N = np.array(P), np.array(N)
    if rot is not None:
        P, N = P @ rot.T, N @ rot.T
    return P + np.asarray(center), N, np.array(T)


def rot_axis(axis, ang):
    axis = np.asarray(axis, float) / np.linalg.norm(axis)
    x, y, z = axis
    c, s = np.cos(ang), np.sin(ang)
    return np.array([[c + x * x * (1 - c), x * y * (1 - c) - z * s, x * z * (1 - c) + y * s],
                     [y * x * (1 - c) + z * s, c + y * y * (1 - c), y * z * (1 - c) - x * s],
                     [z * x * (1 - c) - y * s, z * y * (1 - c) + x * s, c + z * z * (1 - c)]])


def raycast(P, T, origins, dirs):
    """Nearest hit of each ray with the triangle set. Returns (t, tri index, barycentric (n,3)); t=inf on miss."""
    v0, v1, v2 = P[T[:, 0]], P[T[:, 1]], P[T[:, 2]]
    e1, e2 = v1 - v0, v2 - v0
    out_t = np.full(len(origins), np.inf)
    out_i = np.full(len(origins), -1)
    out_b = np.zeros((len(origins), 3))
    for k, (o, d) in enumerate(zip(origins, dirs)):
        h = np.cross(d, e2)
        a = (e1 * h).sum(1)
        ok = np.abs(a) > 1e-12
        f = np.where(ok, 1.0 / np.where(ok, a, 1), 0)
        s = o - v0
        u = f * (s * h).sum(1)
        q = np.cross(s, e1)
        v = f * (q * d).sum(1)
        t = f * (e2 * q).sum(1)
        hit = ok & (u >= -1e-6) & (v >= -1e-6) & (u + v <= 1 + 1e-6) & (t > 1e-6)
        if hit.any():
            t = np.where(hit, t, np.inf)
            i = int(np.argmin(t))
            out_t[k], out_i[k], out_b[k] = t[i], i, (1 - u[i] - v[i], u[i], v[i])
    return out_t, out_i, out_b


def bake_uv(UV, T, attrs, size):
    """Rasterise triangles in UV space. attrs: list of (n,k) arrays. Returns (mask, [maps])."""
    mask = np.zeros((size, size), bool)
    maps = [np.zeros((size, size, a.shape[1]), np.float32) for a in attrs]
    uv = UV * size - 0.5
    for tri in T:
        p = uv[tri]
        x0, y0 = np.floor(p.min(0)).astype(int) - 1
        x1, y1 = np.ceil(p.max(0)).astype(int) + 1
        x0, y0, x1, y1 = max(x0, 0), max(y0, 0), min(x1, size - 1), min(y1, size - 1)
        if x1 < x0 or y1 < y0:
            continue
        xs, ys = np.meshgrid(np.arange(x0, x1 + 1), np.arange(y0, y1 + 1))
        d = (p[1, 1] - p[2, 1]) * (p[0, 0] - p[2, 0]) + (p[2, 0] - p[1, 0]) * (p[0, 1] - p[2, 1])
        if abs(d) < 1e-12:
            continue
        w0 = ((p[1, 1] - p[2, 1]) * (xs - p[2, 0]) + (p[2, 0] - p[1, 0]) * (ys - p[2, 1])) / d
        w1 = ((p[2, 1] - p[0, 1]) * (xs - p[2, 0]) + (p[0, 0] - p[2, 0]) * (ys - p[2, 1])) / d
        w2 = 1 - w0 - w1
        eps = -0.75 / max(np.sqrt(abs(d)), 1e-6)   # ~1 texel of conservative padding
        ins = (w0 >= eps) & (w1 >= eps) & (w2 >= eps)
        strict = (w0 >= 0) & (w1 >= 0) & (w2 >= 0)
        write = ins & (strict | ~mask[ys, xs])
        if not write.any():
            continue
        yy, xx = ys[write], xs[write]
        mask[yy, xx] = True
        for a, mp in zip(attrs, maps):
            mp[yy, xx] = (w0[write][:, None] * a[tri[0]] + w1[write][:, None] * a[tri[1]] + w2[write][:, None] * a[tri[2]])
    return mask, maps

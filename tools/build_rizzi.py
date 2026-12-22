"""Build public/models/rizzi.vrm from the VRoid base avatar.

    python3 tools/build_rizzi.py [--fast]

Pipeline (all procedural, no manual steps):
  1. load assets/base/AvatarSample_A.vrm (VRoid sample, see README for licence terms)
  2. strip the original outfit, repaint the body as Rizzi's charcoal tech undersuit
  3. grow the white cropped jacket, collar and boot shafts out of the body surface
     (so they inherit the body's skin weights and deform with it)
  4. add the RIZZI badge, crab sleeve patch and the 3D crab hairpin
  5. recolour hair / brows / eyes, retune MToon materials, rewrite VRM meta
"""
import io
import os
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(__file__))
import paint as pt                                   # noqa: E402
from meshops import Mesh, bake_uv, raycast, rot_axis, uv_sphere   # noqa: E402
from vrmlib import Glb                               # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.path.join(ROOT, 'assets/base/AvatarSample_A.vrm')
OUT = os.path.join(ROOT, 'public/models/rizzi.vrm')
FAST = '--fast' in sys.argv
TEX = 2048
SS = 1 if FAST else 2                                # supersampling of painted textures


def img(g, name):
    i = next(k for k, im in enumerate(g.j['images']) if im['name'] == name)
    return i, Image.open(io.BytesIO(g.images[i]))


def set_img(g, name, im):
    i = next(k for k, m in enumerate(g.j['images']) if m['name'] == name)
    g.images[i] = pt.png_bytes(im)
    g.j['images'][i]['mimeType'] = 'image/png'


def mat_props(g, name):
    return next(m for m in g.j['extensions']['VRM']['materialProperties'] if m['name'] == name)


def clone_material(g, src_name, new_name, tex_index=None, **over):
    """Duplicate a glTF material together with its VRM0 MToon property block."""
    import copy
    j = g.j
    si = g.material_index(src_name)
    m = copy.deepcopy(j['materials'][si])
    m['name'] = new_name
    mp = copy.deepcopy(j['extensions']['VRM']['materialProperties'][si])
    mp['name'] = new_name
    if tex_index is not None:
        m['pbrMetallicRoughness']['baseColorTexture']['index'] = tex_index
        mp['textureProperties']['_MainTex'] = tex_index
        mp['textureProperties']['_ShadeTexture'] = tex_index
    j['materials'].append(m)
    j['extensions']['VRM']['materialProperties'].append(mp)
    return len(j['materials']) - 1


# ============================================================================ design parameters
ARM_JOINTS = ('UpperArm', 'LowerArm', 'Hand', 'Thumb', 'Index', 'Middle', 'Ring', 'Little')
NECK_F, NECK_Y, NECK_R = -0.008, 1.310, 0.068   # neckline: sphere at the base of the neck (frontness, height, radius)
CUFF_X = 0.527
BOOT_TOP, BOOT_LOW = 0.205, 0.046


def torso_f0(y):
    """Frontness of the torso axis per height (the VRoid body leans, so it is not 0)."""
    return pt.piecewise(y, [(0.88, 0.0), (0.96, 0.026), (1.04, 0.044), (1.16, 0.031), (1.24, 0.005), (1.30, -0.010)])


def hem_y(X, F):
    return 0.999 - 0.010 * pt.ss(0.0, 0.08, F)


def open_x(y):
    return pt.piecewise(y, [(0.98, 0.066), (1.10, 0.057), (1.20, 0.047), (1.27, 0.036), (1.34, 0.028)])


JACKET = {'hem_y': hem_y, 'open_x': open_x, 'f0': torso_f0}


def leg_uv(m):
    return ((m.UV[:, 0] < 0.2393) | (m.UV[:, 0] > 0.7607)) & (m.UV[:, 1] >= 0.497)


def arm_weight(m, joint_names):
    D = m.dense_weights(len(joint_names))
    ids = [i for i, n in enumerate(joint_names) if any(k in n for k in ARM_JOINTS)]
    return D[:, ids].sum(1)


def neck_d(P):
    return np.sqrt(P[:, 0] ** 2 + (-P[:, 2] - NECK_F) ** 2 + (P[:, 1] - NECK_Y) ** 2) - NECK_R


# ============================================================================ jacket
def build_jacket(src, joint_names):
    keep = ~leg_uv(src)[src.T].any(1) & (src.P[src.T][:, :, 1].min(1) > 0.90)
    m = src.select_tris(keep)
    m.recompute_normals()
    aw = np.clip(arm_weight(m, joint_names), 0, 1)
    tw = 1 - aw
    m.P = m.P + m.N * (0.0125 * tw + 0.0095 * aw)[:, None]
    x, y, F = m.P[:, 0], m.P[:, 1], -m.P[:, 2]
    X = np.abs(x)
    f0 = torso_f0(y)
    # cloth "tents" below the bust instead of hugging the under-bust
    frontw = tw * pt.ss(0.0, 0.03, F - f0)
    band = (tw > 0.6) & (np.abs(y - 1.165) < 0.03)
    bins = np.linspace(0, 0.13, 14)
    env = np.array([F[band & (np.abs(X - b) < 0.012)].max(initial=-1) for b in bins])
    env = np.where(env < 0, np.nan, env)
    ok = ~np.isnan(env)
    envF = np.interp(X, bins[ok], env[ok])
    target = envF - 0.22 * np.clip(1.165 - y, 0, 1) - 0.004
    F2 = np.where(y < 1.165, np.maximum(F, target), F)
    F = F + (F2 - F) * frontw
    # boxy cut: push sides and back outwards towards the hem
    k = 0.020 * pt.ss(1.16, 1.0, y) * tw
    r = np.maximum(np.hypot(x, F - f0), 1e-6)
    x = x + x / r * k
    F = F + (F - f0) / r * k * np.where(F < f0, 1.0, 0.35)
    m.P = np.stack([x, y, -F], 1)
    m.smooth(8, 0.5, weight=np.clip(tw * 1.2, 0.35, 1), pin=border_verts(m))
    m.recompute_normals()
    full = m.copy()

    # ---- cut the pattern ----
    X, y, F = np.abs(m.P[:, 0]), m.P[:, 1], -m.P[:, 2]
    m = m.clip(y - hem_y(X, F))
    X, y, F = np.abs(m.P[:, 0]), m.P[:, 1], -m.P[:, 2]
    m = m.clip(np.where(F > torso_f0(y), X - open_x(y), 1.0))
    m = m.clip(neck_d(m.P))
    m = m.clip(CUFF_X - np.abs(m.P[:, 0]))
    # drop tiny disconnected crumbs left by the cuts
    m = largest_components(m, min_tris=40)
    m.recompute_normals()
    return m, full


def border_verts(m):
    pin = np.zeros(len(m.P), bool)
    for a, b in m.boundary_edges():
        pin[a] = pin[b] = True
    ids = m.weld_ids()
    hit = np.zeros(ids.max() + 1, bool)
    hit[ids[pin]] = True
    return hit[ids]


def largest_components(m, min_tris):
    ids = m.weld_ids()
    T = ids[m.T]
    parent = np.arange(ids.max() + 1)

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a
    for a, b, c in T:
        ra, rb, rc = find(a), find(b), find(c)
        parent[rb] = ra
        parent[rc] = ra
    comp = np.array([find(a) for a in T[:, 0]])
    u, cnt = np.unique(comp, return_counts=True)
    good = set(u[cnt >= min_tris])
    return m.select_tris(np.array([c in good for c in comp]))


def shell_with_rim(m, depth):
    """Outer shell + strip along every open edge so the garment reads as thick cloth."""
    rim = m.rim(depth)
    out = Mesh.join([m, rim]) if rim is not None else m
    return out


def cull_body_under_jacket(src):
    P = src.P
    X, y, F = np.abs(P[:, 0]), P[:, 1], -P[:, 2]
    cov = (y > hem_y(X, F) + 0.035) & ((F <= torso_f0(y) - 0.0) & (X > 0.03) | (X > open_x(y) + 0.028)) \
        & (neck_d(P) > 0.022) & (X < CUFF_X - 0.03) & ~leg_uv(src)
    return src.select_tris(~cov[src.T].all(1))


# ============================================================================ collar
def build_collar(jacket, uvrect):
    """Stand-up collar grown from the jacket neckline. uvrect = (u0, v0, u1, v1) in the detail atlas."""
    edges = jacket.boundary_edges()
    vs = np.array(sorted({v for e in edges for v in e}))
    vs = vs[np.abs(neck_d(jacket.P[vs])) < 2e-4]
    P = jacket.P[vs]
    psi = np.mod(np.arctan2(P[:, 0], -P[:, 2] - NECK_F), 2 * np.pi)       # 0 = front, pi = back
    o = np.argsort(psi)
    vs, psi, P = vs[o], psi[o], P[o]
    n = 56
    ps = np.linspace(psi[0], psi[-1], n)
    yb = np.interp(ps, psi, P[:, 1])
    rb = np.interp(ps, psi, np.hypot(P[:, 0], -P[:, 2] - NECK_F))
    near = np.abs(ps[:, None] - psi[None, :]).argmin(1)
    H, lean, thick = 0.050, 0.20, 0.0045
    # front corners: the collar gets lower and is cut back diagonally near the opening
    edge = np.minimum(ps - ps[0], ps[-1] - ps)                          # radians from the front edge
    hk = 0.62 + 0.38 * pt.ss(0.0, 0.55, edge)
    rows = [(0.0, 0.0), (0.45, 0.0), (1.0, 0.0), (1.0, -thick), (0.45, -thick), (0.0, -thick)]   # (height frac, radial offset)
    Pn, UV, J, W = [], [], [], []
    u0, v0, u1, v1 = uvrect
    for ri, (hf, ro) in enumerate(rows):
        h = H * hk * hf
        rad = rb + 0.0035 + lean * h + ro + 0.006 * hf * (1 - hk)
        Pn.append(np.stack([np.sin(ps) * rad, yb - 0.004 + h, -(NECK_F + np.cos(ps) * rad)], 1))
        inner = ro < 0
        uu = u0 + (u1 - u0) * (ps - ps[0]) / (ps[-1] - ps[0])
        vv = (v0 + (v1 - v0) * (0.5 - 0.5 * hf)) if not inner else (v0 + (v1 - v0) * (0.5 + 0.5 * hf))
        UV.append(np.stack([uu, np.full(n, vv) if np.isscalar(vv) else vv], 1))
        J.append(jacket.J[vs[near]])
        W.append(jacket.W[vs[near]])
    T = []
    R = len(rows)
    for r in range(R - 1):
        for i in range(n - 1):
            a, b, c, d = r * n + i, r * n + i + 1, (r + 1) * n + i, (r + 1) * n + i + 1
            T += [[a, c, b], [b, c, d]]
    # end caps at the front edges
    for i, flip in ((0, False), (n - 1, True)):
        for r in range(R // 2):
            a, b, c, d = r * n + i, (r + 1) * n + i, (R - 1 - r) * n + i, (R - 2 - r) * n + i
            T += ([[a, b, c], [b, d, c]] if not flip else [[a, c, b], [b, c, d]])
    Pn = np.vstack(Pn)
    m = Mesh(Pn, np.zeros_like(Pn), np.vstack(UV), np.vstack(J), np.vstack(W), np.array(T))
    m.recompute_normals(weld=True)
    # make sure the outer face looks outwards
    c = m.P[:n].mean(0)
    if ((m.P[:n] - [0, c[1], -NECK_F]) * m.N[:n]).sum() < 0:
        m.flip()
    return m


# ============================================================================ boots
def build_boot_shafts(leg_src, foot_src, joint_names):
    keep = leg_uv(leg_src)[leg_src.T].all(1) & (leg_src.P[leg_src.T][:, :, 1].max(1) < BOOT_TOP + 0.05)
    m = Mesh.join([leg_src.select_tris(keep), foot_src])
    m.recompute_normals()
    y = m.P[:, 1]
    off = 0.0075 + 0.0035 * pt.ss(BOOT_TOP - 0.05, BOOT_TOP, y)        # slight flare at the top
    m.P = m.P + m.N * off[:, None]
    m.smooth(3, 0.5, pin=border_verts(m))
    m.recompute_normals()
    full = m.copy()
    m = m.clip(BOOT_TOP - m.P[:, 1])
    m = m.clip(m.P[:, 1] - BOOT_LOW)
    m.recompute_normals()
    return m, full


# ============================================================================ decals & props
def project_decal(target, center, normal, up, w, h, uvrect, nx=10, ny=5, lift=0.0016, bend=1.0):
    """Grid patch laid onto `target` (rays along -normal). Returns a skinned Mesh."""
    n = np.asarray(normal, float)
    n /= np.linalg.norm(n)
    u = np.asarray(up, float)
    u = u - n * (u @ n)
    u /= np.linalg.norm(u)
    r = np.cross(u, n)
    gx, gy = np.meshgrid(np.linspace(-0.5, 0.5, nx + 1), np.linspace(0.5, -0.5, ny + 1))
    pts = np.asarray(center)[None] + gx.reshape(-1, 1) * w * r + gy.reshape(-1, 1) * h * u
    t, tri, bc = raycast(target.P, target.T, pts + n * 0.08, np.broadcast_to(-n, pts.shape))
    hit = np.isfinite(t)
    depth = np.where(hit, 0.08 - t, np.nan)
    med = np.nanmedian(depth)
    depth = np.where(hit, depth, med)
    depth = np.maximum(depth, med + (depth - med) * bend)
    P = pts + n * (depth + lift)[:, None]
    nj = int(target.J.max()) + 1
    D = target.dense_weights(nj)
    # weights: barycentric at the hit, fallback to the nearest hit point
    tri = np.where(hit, tri, tri[hit][np.abs(np.arange(len(tri))[:, None] - np.nonzero(hit)[0][None]).argmin(1)])
    bc = np.where(hit[:, None], bc, 1 / 3)
    Dw = (D[target.T[tri]] * bc[:, :, None]).sum(1)
    J, W = Mesh.sparse_weights(Dw)
    u0, v0, u1, v1 = uvrect
    UV = np.stack([u0 + (gx.reshape(-1) + 0.5) * (u1 - u0), v0 + (0.5 - gy.reshape(-1)) * (v1 - v0)], 1)
    T = []
    for jy in range(ny):
        for ix in range(nx):
            a = jy * (nx + 1) + ix
            b, c, d = a + 1, a + nx + 1, a + nx + 2
            T += [[a, c, b], [b, c, d]]
    m = Mesh(P, np.tile(n, (len(P), 1)), UV, J, W, np.array(T))
    m.recompute_normals(weld=False)
    if (m.N @ n).mean() < 0:
        m.flip()
    return m


def build_crab_pin(center, normal, up, head_joint, uv_red, scale=1.0):
    """Little 3D crab hair clip made of ellipsoids, rigidly skinned to the head."""
    n = np.asarray(normal, float); n /= np.linalg.norm(n)
    u = np.asarray(up, float); u = u - n * (u @ n); u /= np.linalg.norm(u)
    r = np.cross(u, n)
    B = np.stack([r, u, n], 1)                       # local (right, up, out) -> world
    parts = []

    def blob(c, rad, rz=0.0, seg=14, rings=8):
        R = rot_axis([0, 0, 1], rz)
        P, N, T = uv_sphere([0, 0, 0], rad, seg, rings, R)
        parts.append((P + np.asarray(c), N, T))
    s = scale
    blob((0, -0.001 * s, 0.0035 * s), (0.0125 * s, 0.0092 * s, 0.0062 * s), seg=18, rings=10)       # carapace
    for sx in (-1, 1):
        blob((sx * 0.0125 * s, 0.0085 * s, 0.003 * s), (0.0028 * s, 0.0058 * s, 0.0026 * s), rz=-sx * 0.75)   # arm
        blob((sx * 0.0165 * s, 0.0150 * s, 0.0032 * s), (0.0058 * s, 0.0070 * s, 0.0040 * s), rz=sx * 0.25)   # claw
        blob((sx * 0.0128 * s, 0.0205 * s, 0.0032 * s), (0.0022 * s, 0.0042 * s, 0.0024 * s), rz=-sx * 0.5)   # pincer tip
        for i, (ang, ln, yy) in enumerate(((0.35, 0.0085, 0.001), (0.0, 0.0090, -0.0035), (-0.45, 0.0080, -0.0075))):
            cx = sx * (0.0125 + 0.0055) * s
            blob((cx, (yy - 0.0035 * abs(ang)) * s, 0.0018 * s), (ln * s * 0.62, 0.0019 * s, 0.0019 * s), rz=sx * (ang - 0.35), seg=10, rings=6)
    P = np.vstack([p for p, _, _ in parts])
    N = np.vstack([q for _, q, _ in parts])
    off, T = 0, []
    for p, _, t in parts:
        T.append(t + off)
        off += len(p)
    T = np.vstack(T)
    Pw = np.einsum('ni,ji->nj', P.astype(np.float64), B.astype(np.float64)) + np.asarray(center, float)
    Nw = np.einsum('ni,ji->nj', N.astype(np.float64), B.astype(np.float64))
    k = len(Pw)
    J = np.zeros((k, 4), int); J[:, 0] = head_joint
    W = np.zeros((k, 4)); W[:, 0] = 1
    UV = np.tile(np.asarray(uv_red, float), (k, 1))
    m = Mesh(Pw, Nw, UV, J, W, T)
    # fix winding so that faces look along their normals
    fn = np.cross(m.P[T[:, 1]] - m.P[T[:, 0]], m.P[T[:, 2]] - m.P[T[:, 0]])
    bad = (fn * m.N[T[:, 0]]).sum(1) < 0
    m.T[bad] = m.T[bad][:, ::-1]
    return m


# ============================================================================ textures
ATLAS = 1024
A_BADGE = (0, 0, 640, 256)
A_CRAB = (0, 256, 512, 768)
A_COLLAR = (0, 800, 1024, 928)
A_SW = {'red': (720, 40), 'white': (720, 168), 'dark': (720, 296), 'cyan': (720, 424), 'sole': (720, 552)}


def rect_uv(r):
    return (r[0] / ATLAS, r[1] / ATLAS, r[2] / ATLAS, r[3] / ATLAS)


def detail_atlas():
    im = Image.new('RGBA', (ATLAS, ATLAS), (0, 0, 0, 0))
    im.alpha_composite(pt.badge_art(640, 256), (0, 0))
    im.alpha_composite(pt.crab_art(512), (0, 256))
    from PIL import ImageDraw
    d = ImageDraw.Draw(im)
    for name, (x, y) in A_SW.items():
        col = {'red': pt.RED, 'white': pt.WHITE, 'dark': pt.DARK, 'cyan': pt.CYAN, 'sole': pt.SOLE}[name]
        d.rectangle([x - 40, y - 40, x + 88, y + 88], fill=pt.u8(col) + (255,))
    # collar strip: u along the neck (front-left ... back ... front-right), upper half = outside, lower half = inside
    x0, y0, x1, y1 = A_COLLAR
    d.rectangle([x0, y0 - 8, x1, y1 + 8], fill=pt.u8(pt.WHITE) + (255,))
    mid = (y0 + y1) // 2
    d.line([x0, y0 + 10, x1, y0 + 10], fill=pt.u8(pt.WHITE_LINE) + (255,), width=2)          # top-stitch outside
    d.line([x0, mid + 14, x1, mid + 14], fill=pt.u8(pt.WHITE_LINE) + (255,), width=2)        # seam inside
    for xa, xb in ((40, 86), (ATLAS - 86, ATLAS - 40)):                                      # cyan tabs near the front edges
        for ya, yb in ((y0 + 22, mid - 6), (mid + 22, y1 - 10)):
            d.rectangle([xa, ya, xb, yb], fill=pt.u8(pt.CYAN) + (255,), outline=pt.u8(pt.DARK_LINE) + (255,), width=2)
    return im


def paint_outfit(pos, prim, uu, vv):
    """Shared texture of the jacket and the boot shafts (both live on body UVs, on different islands)."""
    col = pt.paint_jacket(pos, prim, uu, vv, JACKET)
    x, y, z = pos[..., 0], pos[..., 1], pos[..., 2]
    X, F = np.abs(x), -z
    is_leg = ((uu < 0.2393) | (uu > 0.7607)) & (vv >= 0.497) & (prim == 0)
    boot = (is_leg | (prim == 1))
    cv = pt.Canvas(x.shape, pt.WHITE)
    ang, _ = pt.leg_coords(X, y, F)
    k = np.radians(1.0) * 0.045
    # sculpted canon boot collar: short dark front ankle tongue (y >= 0.145) + white instep armor below
    tongue_w = pt.piecewise(y, [(0.142, 0.009), (0.168, 0.016), (BOOT_TOP, 0.021)])
    tongue = np.maximum(np.abs(ang - 86) * k - tongue_w, 0.142 - y)
    cv.fill(pt.DARK, tongue)
    cv.line(pt.DARK_LINE, tongue, 0.0022)
    back_flex = np.maximum(np.abs(ang + 90) * k - pt.piecewise(y, [(0.09, 0.008), (0.16, 0.013), (BOOT_TOP, 0.016)]), 0.088 - y)
    cv.fill(pt.DARK, back_flex)
    cv.line(pt.DARK_LINE, back_flex, 0.0020)
    # thin dark top trim along the white ankle flaps + outer-ankle cyan tech tab
    flap_top = np.abs(y - (BOOT_TOP - 0.0042)) - 0.0042
    cv.fill(pt.DARK, flap_top)
    cv.line(pt.DARK_LINE, flap_top, 0.0016)
    tab_frame = np.maximum(np.abs(ang - 28) * k - 0.0135, np.abs(y - 0.166) - 0.0095)
    cv.fill(pt.DARK, tab_frame)
    cv.line(pt.DARK_LINE, tab_frame, 0.0018)
    tab_cy = np.maximum(np.abs(ang - 28) * k - 0.0092, np.abs(y - 0.166) - 0.0056)
    cv.fill(pt.CYAN, tab_cy)
    # crisp centre instep seam + diagonal ankle wing seam on the white armor
    white_m = (tongue > 0.003).astype(np.float32) * (back_flex > 0.003).astype(np.float32)
    cv.line(pt.WHITE_LINE, (ang - 86) * k, 0.0016, white_m * (y < 0.142))
    cv.line(pt.WHITE_LINE, (y - 0.132) - 0.48 * np.abs(ang - 86) * k, 0.0017, white_m)
    col = np.where(boot[..., None], cv.c, col)
    return col


def sculpt_hair(g):
    """Gentle canon hair shaping: fuller chin-framing inward-curved bob + parted bangs revealing brows."""
    hair_mesh = g.mesh('Hair')
    pa = hair_mesh['primitives'][0]['attributes']['POSITION']
    P = g.acc[pa].copy().astype(np.float64)
    x, y, z = P[:, 0], P[:, 1], P[:, 2]
    X, F = np.abs(x), -z
    # isolate front bangs from side/back bob
    bang = pt.ss(0.058, 0.088, F) * (1 - pt.ss(0.056, 0.078, X)) * pt.ss(1.385, 1.415, y)
    bob = 1.0 - bang
    # 1. fuller rounded cheek/ear silhouette + slightly longer inward-tucked bob ends
    puff = 0.0075 * np.exp(-((y - 1.405) / 0.065) ** 2) * bob
    tuck = -0.0048 * pt.ss(1.355, 1.300, y) * bob
    rx, rf = x, F - (-0.010)
    rr = np.maximum(np.hypot(rx, rf), 1e-6)
    x = x + (rx / rr) * (puff * 1.15 + tuck)
    F = F + (rf / rr) * (puff * 0.55 + tuck * 0.8)
    y = y - 0.014 * pt.ss(1.425, 1.305, y) * bob
    # 2. subtle off-centre part on her left (-X), lifting bang tips slightly so her eyebrows read clearly
    low_bang = bang * pt.ss(1.478, 1.406, y)
    left_open = 0.45 + 0.55 * pt.ss(0.025, -0.045, x)
    y = y + 0.0105 * low_bang * left_open
    x = x + 0.0045 * low_bang * pt.ss(-0.060, 0.015, x)
    F = F + 0.0020 * low_bang
    g.acc[pa] = np.stack([x, y, -F], 1).astype(np.float32)


def recolor_hair(im, strength=1.0):
    """Dark-brown bob: flatten the base hair's pink tip gradient, keep strand detail."""
    a = np.asarray(im.convert('RGBA'), np.float32) / 255
    L = a[..., 0] * np.float32(0.299) + a[..., 1] * np.float32(0.587) + a[..., 2] * np.float32(0.114)
    row = L.mean(1, keepdims=True)
    detail = L - row
    h = a.shape[0]
    v = np.linspace(0, 1, h, dtype=np.float32)[:, None]
    base = 0.44 + 0.10 * np.exp(-((v - 0.16) / 0.10) ** 2) - 0.10 * v       # soft band of light near the crown
    t = np.clip(base + detail * 2.2, 0, 1)[..., None]
    lo, mid, hi = pt.rgb('#231714'), pt.rgb('#3f2b25'), pt.rgb('#7a5646')
    col = np.where(t < 0.5, lo + (mid - lo) * (t / 0.5), mid + (hi - mid) * ((t - 0.5) / 0.5))
    out = np.concatenate([col, a[..., 3:]], -1)
    return Image.fromarray(np.clip(out * 255 + 0.5, 0, 255).astype(np.uint8))


def tint(im, mul=(1, 1, 1), sat=1.0, gain=1.0):
    a = np.asarray(im.convert('RGBA'), np.float32) / 255
    c = a[..., :3]
    L = (c[..., 0] * np.float32(0.299) + c[..., 1] * np.float32(0.587) + c[..., 2] * np.float32(0.114))[..., None]
    c = (L + (c - L) * sat) * np.asarray(mul, np.float32) * gain
    out = np.concatenate([np.clip(c, 0, 1), a[..., 3:]], -1)
    return Image.fromarray((out * 255 + 0.5).astype(np.uint8))


# ============================================================================ materials & meta
def tune_materials(g, body_shade_tex):
    """Cel shading for the outfit (the base avatar ships almost unlit) and reference-like ink outlines."""
    j = g.j
    ink = [0.16, 0.13, 0.15, 1]

    def tune(name, shade=None, shift=None, toony=None, outline=None, shade_tex=None, flat_normal=False):
        mp = mat_props(g, name)
        f, v, t = mp['floatProperties'], mp['vectorProperties'], mp['textureProperties']
        if shade is not None:
            v['_ShadeColor'] = list(shade) + [1]
        if shift is not None:
            f['_ShadeShift'] = shift
        if toony is not None:
            f['_ShadeToony'] = toony
        if shade_tex is not None:
            t['_ShadeTexture'] = shade_tex
        if outline is not None:
            f['_OutlineWidth'] = outline
            f['_OutlineWidthMode'] = 1 if outline > 0 else 0
            f['_OutlineColorMode'] = 0
            v['_OutlineColor'] = ink
            mp['keywordMap'].pop('MTOON_OUTLINE_WIDTH_WORLD', None)
            mp['keywordMap'].pop('MTOON_OUTLINE_COLOR_FIXED', None)
            if outline > 0:
                mp['keywordMap']['MTOON_OUTLINE_WIDTH_WORLD'] = True
                mp['keywordMap']['MTOON_OUTLINE_COLOR_FIXED'] = True
        if flat_normal:
            flat = next(i for i, tx in enumerate(j['textures']) if j['images'][tx['source']]['name'] == 'Shader_NoneNormal')
            t['_BumpMap'] = flat
            j['materials'][g.material_index(name)]['normalTexture']['index'] = flat

    cool = (0.80, 0.80, 0.90)
    tune('Rizzi_Body_SKIN', shade=(1, 1, 1), shade_tex=body_shade_tex, shift=-0.08, toony=0.92, outline=0.11, flat_normal=True)
    tune('Rizzi_Outfit_CLOTH', shade=cool, shift=-0.08, toony=0.92, outline=0.13)
    tune('Rizzi_Detail_CLOTH', shade=cool, shift=-0.08, toony=0.92, outline=0.10)
    tune('Rizzi_Decal_CLOTH', shade=(0.86, 0.86, 0.93), shift=-0.08, toony=0.92, outline=0.0)
    tune('Rizzi_Boots_CLOTH', shade=cool, shift=-0.08, toony=0.92, outline=0.13)
    for k in range(1, 5):
        tune('F00_000_Hair_00_HAIR_%02d' % k, shade=(0.72, 0.66, 0.72), shift=-0.12, toony=0.75)
    mat_props(g, 'F00_000_00_Face_00_SKIN')['vectorProperties']['_OutlineColor'] = [0.36, 0.20, 0.20, 1]
    # the old body normal map (underwear folds) no longer matches the suit: shrink the unused image
    i, _ = img(g, 'F00_000_00_Body_00_nml')
    g.images[i] = pt.png_bytes(Image.new('RGB', (8, 8), (128, 128, 255)))


def add_expressions(g):
    """Rizzi's own faces on top of the stock presets: open-eyed smile, toothy grin, wink,
    plus smooth asymmetric canon expressions from her sticker pack (Smirk, Seriously, Warm, Focus)."""
    j = g.j
    face_mesh = g.mesh('Face')
    face = j['meshes'].index(face_mesh)
    prims = face_mesh['primitives']
    names = prims[0]['extras']['targetNames']
    idx = {n.split('Fcl_')[-1]: i for i, n in enumerate(names) if 'Fcl_' in n}
    P = g.acc[prims[0]['attributes']['POSITION']]
    # Smooth 4.4 cm cosine transition across the nose/lips midline (x < 0 is her left side, where the crab pin is)
    wL = pt.ss(0.022, -0.022, P[:, 0])[:, None].astype(np.float32)
    wR = (1.0 - wL).astype(np.float32)

    def dpos(key):
        return g.acc[prims[0]['targets'][idx[key]]['POSITION']].astype(np.float32)

    def dnml(key):
        return g.acc[prims[0]['targets'][idx[key]]['NORMAL']].astype(np.float32)

    def add_custom_target(tname, terms):
        dp = np.zeros_like(P, dtype=np.float32)
        dn = np.zeros_like(P, dtype=np.float32)
        for weight, key in terms:
            dp = dp + weight * dpos(key)
            dn = dn + weight * dnml(key)
        pa = g.add_accessor(dp)
        na = g.add_accessor(dn)
        t_idx = len(prims[0]['targets'])
        for p in prims:
            p['targets'].append({'POSITION': pa, 'NORMAL': na})
            if 'extras' in p and 'targetNames' in p['extras']:
                p['extras']['targetNames'].append(f'Fcl_{tname}')
        idx[tname] = t_idx

    # Asymmetric playful smirk (smirk_tease.png): left mouth corner up, left brow arched, warm eyes
    add_custom_target('Rizzi_Smirk', [
        (0.84 * wL + 0.18 * wR, 'MTH_Fun'),
        (0.28 * wL, 'MTH_Up'),
        (0.48 * wL, 'BRW_Surprised'),
        (0.42 * wR, 'BRW_Angry'),
        (0.26, 'Eye_Fun'),
        (0.18 * wR, 'EYE_Angry'),
    ])
    # Skeptical deadpan "Серьёзно?" (seriously.png): calm half-lidded eyes, asymmetric brow, flat mouth
    add_custom_target('Rizzi_Seriously', [
        (0.56 * wR + 0.16 * wL, 'BRW_Angry'),
        (0.26 * wL, 'BRW_Surprised'),
        (0.22 * wL, 'BRW_Sorrow'),
        (0.22, 'EYE_Close'),
        (0.24, 'EYE_Angry'),
        (0.50, 'MTH_Neutral'),
        (0.18, 'MTH_Down'),
    ])
    # Determined engineering focus (focus_working.png): focused brows, lively alert eyes, slight confident smile
    add_custom_target('Rizzi_Focus', [
        (0.48, 'BRW_Angry'),
        (0.24, 'EYE_Angry'),
        (0.18, 'Eye_Fun'),
        (0.44 * wL + 0.16 * wR, 'MTH_Fun'),
        (0.15, 'MTH_Up'),
    ])

    groups = j['extensions']['VRM']['blendShapeMaster']['blendShapeGroups']

    def group(name, **binds):
        groups.append({'name': name, 'presetName': 'unknown', 'isBinary': False, 'materialValues': [],
                       'binds': [{'mesh': face, 'index': idx[k], 'weight': w} for k, w in binds.items()]})
    group('Smile', MTH_Fun=100, BRW_Fun=40, Eye_Fun=24)
    group('Grin', MTH_Joy=95, BRW_Joy=45, Eye_Fun=35)
    group('Wink', MTH_Joy=82, BRW_Joy=40, EYE_Joy_L=100)
    group('Smirk', Rizzi_Smirk=100)
    group('Seriously', Rizzi_Seriously=100)
    group('Warm', MTH_Fun=82, BRW_Fun=35, BRW_Sorrow=26, EYE_Joy=78)
    group('Focus', Rizzi_Focus=100)


def optimize(g):
    """Game-readiness clean-up of data inherited from the VRoid export."""
    j = g.j
    # 1. the hair comes as ~80 primitives over 4 materials that share one vertex buffer: merge the
    #    index buffers per material (80 draw calls -> 4)
    for mesh in j['meshes']:
        groups, order = {}, []
        for p in mesh['primitives']:
            key = (p['material'], tuple(sorted(p['attributes'].items())), str(p.get('targets')))
            if key not in groups:
                groups[key] = []
                order.append(key)
            groups[key].append(p)
        merged = []
        for key in order:
            ps = groups[key]
            idx = np.concatenate([g.acc[p['indices']].astype(np.uint32) for p in ps]).reshape(-1, 3)
            keep = (idx[:, 0] != idx[:, 1]) & (idx[:, 1] != idx[:, 2]) & (idx[:, 0] != idx[:, 2])
            if len(ps) > 1 or not keep.all():
                ps[0]['indices'] = g.add_accessor(idx[keep].reshape(-1), index=True)
            merged.append(ps[0])
        mesh['primitives'] = merged
    # 2. joints that carry zero weight must be index 0 (glTF validity)
    done = set()
    for mesh in j['meshes']:
        for p in mesh['primitives']:
            ja, wa = p['attributes'].get('JOINTS_0'), p['attributes'].get('WEIGHTS_0')
            if ja is None or ja in done:
                continue
            done.add(ja)
            g.acc[ja] = np.where(g.acc[wa] > 0, g.acc[ja], 0).astype(g.acc[ja].dtype)
    # 3. skin.skeleton has to be a common root of the joints
    root = g.node('Root')
    for sk in j['skins']:
        sk['skeleton'] = root
    # 4. drop accessors nothing refers to any more (old outfit, pre-merge index buffers)
    used = set()
    for mesh in j['meshes']:
        for p in mesh['primitives']:
            used.add(p['indices'])
            used.update(p['attributes'].values())
            for t in p.get('targets', []):
                used.update(t.values())
    for sk in j['skins']:
        used.add(sk['inverseBindMatrices'])
    remap, acc, meta, idxset = {}, [], [], set()
    for i in sorted(used):
        remap[i] = len(acc)
        acc.append(g.acc[i])
        meta.append(g.acc_meta[i])
        if i in g._index_acc:
            idxset.add(remap[i])
    g.acc, g.acc_meta, g._index_acc = acc, meta, idxset
    for mesh in j['meshes']:
        for p in mesh['primitives']:
            p['indices'] = remap[p['indices']]
            p['attributes'] = {k: remap[v] for k, v in p['attributes'].items()}
            if 'targets' in p:
                p['targets'] = [{k: remap[v] for k, v in t.items()} for t in p['targets']]
    for sk in j['skins']:
        sk['inverseBindMatrices'] = remap[sk['inverseBindMatrices']]


def write_meta(g):
    vrm = g.j['extensions']['VRM']
    vrm['meta'].update({
        'title': 'Rizzi', 'version': '1.0', 'author': 'Konstantin / Rizzi project',
        'reference': 'Built on VRoid Studio sample avatar "AvatarSample_A" (pixiv Inc.)',
        'otherPermissionUrl': 'https://vroid.pixiv.help/hc/en-us/articles/4402394424089',
        'licenseName': 'Other',
    })
    thumb = os.path.join(ROOT, 'assets/base/thumbnail.png')
    with open(thumb, 'rb') as fp:
        set_img(g, 'Thumbnail', Image.open(fp))


# ============================================================================ main
def main():
    g = Glb(BASE)
    j = g.j
    vrm = j['extensions']['VRM']
    body = g.mesh('Body')
    body_node = next(n for n in j['nodes'] if n.get('mesh') == j['meshes'].index(body))
    joint_names = [j['nodes'][k]['name'] for k in j['skins'][body_node['skin']]['joints']]
    head_joint = joint_names.index('J_Bip_C_Head')
    prims = {}
    for p in body['primitives']:
        prims.setdefault(j['materials'][p['material']]['name'], []).append(p)
    skin_prims = prims['F00_000_00_Body_00_SKIN']        # 0 torso+limbs, 1 feet, 2 hands, 3 neck/skull
    shoe_prim = prims['F00_001_01_Shoes_01_CLOTH'][0]
    parts = [Mesh.from_prim(g, p) for p in skin_prims]
    shoes = Mesh.from_prim(g, shoe_prim)
    sculpt_hair(g)
    hair = Mesh.join([Mesh.from_prim(g, p) for p in g.mesh('Hair')['primitives']])

    # ------------------------------------------------------------ bake position maps
    size = TEX * SS
    allm = Mesh.join(parts)
    pid = np.concatenate([np.full(len(m.P), i, np.float32) for i, m in enumerate(parts)])[:, None]
    mask, (pos, prim) = bake_uv(allm.UV, allm.T, [allm.P.astype(np.float32), pid], size)
    prim = np.rint(prim[..., 0]).astype(np.int32)
    vv, uu = np.meshgrid((np.arange(size) + 0.5) / size, (np.arange(size) + 0.5) / size, indexing='ij')
    _, orig = img(g, 'F00_000_00_Body_00')
    orig = np.asarray(orig.convert('RGB').resize((size, size), Image.LANCZOS), np.float32) / 255

    # ------------------------------------------------------------ textures
    col, skin = pt.paint_body(pos, prim, uu, vv, orig)
    shade, _ = pt.finish(pt.shade_of(col, skin), mask, TEX, bg=pt.DARK * 0.75)
    col, _ = pt.finish(col, mask, TEX, bg=pt.DARK)
    set_img(g, 'F00_000_00_Body_00', pt.to_image(col))
    body_shade_tex = g.add_texture(g.add_image(pt.png_bytes(pt.to_image(shade)), 'Rizzi_Body_shade'))
    jacket, jacket_full = build_jacket(parts[0], joint_names)
    boots, boots_full = build_boot_shafts(parts[0], parts[1], joint_names)
    shell = Mesh.join([jacket_full, boots_full])
    omask, (opos,) = bake_uv(shell.UV, shell.T, [shell.P.astype(np.float32)], size)
    col, _ = pt.finish(paint_outfit(opos, prim, uu, vv), omask, TEX, bg=pt.WHITE)
    set_img(g, 'F00_006_01_Tops_01', pt.to_image(col))
    set_img(g, 'F00_008_01_Bottoms_01', detail_atlas())
    ssz = 1024
    smask, (spos,) = bake_uv(shoes.UV, shoes.T, [shoes.P.astype(np.float32)], ssz * SS)
    col, _ = pt.finish(pt.paint_shoe(spos), smask, ssz, bg=pt.WHITE)
    set_img(g, 'F00_001_01_Shoes_01', pt.to_image(col))
    for n in ('F00_000_Hair_00_01', 'F00_000_Hair_00_02', 'F00_000_Hair_00_03', 'F00_000_Hair_00_04'):
        set_img(g, n, recolor_hair(img(g, n)[1]))
    set_img(g, 'F00_000_00_FaceBrow_00', tint(img(g, 'F00_000_00_FaceBrow_00')[1], mul=(0.44, 0.33, 0.30), sat=0.55))
    set_img(g, 'F00_000_00_EyeIris_00', tint(img(g, 'F00_000_00_EyeIris_00')[1], mul=(1.06, 0.98, 0.86), sat=1.18, gain=1.04))

    # ------------------------------------------------------------ geometry
    collar = build_collar(jacket, rect_uv(A_COLLAR))
    body0 = cull_body_under_jacket(parts[0])
    sw = lambda k: (A_SW[k][0] / ATLAS + 0.02, A_SW[k][1] / ATLAS + 0.02)
    badge = project_decal(jacket, (-0.086, 1.198, -0.10), (-0.30, 0.20, -1.0), (0, 1, 0), 0.060, 0.024, rect_uv(A_BADGE), nx=12, ny=6, bend=0.7, lift=0.0022)
    patch = project_decal(jacket, (-0.205, 1.27, -0.018), (0.0, 1.0, -0.50), (1, 0, 0), 0.052, 0.052, rect_uv(A_CRAB), nx=10, ny=10, lift=0.002)
    # hair clip: find the hair surface on her left side lock above the ear/brow (canon reference)
    t, _, _ = raycast(hair.P, hair.T, np.array([[-0.077, 1.456, -1.0]]), np.array([[0.0, 0.0, 1.0]]))
    hp = np.array([-0.077, 1.456, -1.0 + t[0]])
    hn = hp - np.array([0, 1.438, 0.0]); hn /= np.linalg.norm(hn)
    pin = build_crab_pin(hp + hn * 0.0022, hn, (0.20, 1.0, 0.06), head_joint, sw('red'), scale=1.06)

    for nm, new in (('F00_006_01_Tops_01_CLOTH', 'Rizzi_Outfit_CLOTH'), ('F00_008_01_Bottoms_01_CLOTH', 'Rizzi_Detail_CLOTH'),
                    ('F00_001_01_Shoes_01_CLOTH', 'Rizzi_Boots_CLOTH'), ('F00_000_00_Body_00_SKIN', 'Rizzi_Body_SKIN')):
        i = g.material_index(nm)
        j['materials'][i]['name'] = new
        vrm['materialProperties'][i]['name'] = new
    mat_body = g.material_index('Rizzi_Body_SKIN')
    mat_outfit = g.material_index('Rizzi_Outfit_CLOTH')
    mat_detail = g.material_index('Rizzi_Detail_CLOTH')
    mat_decal = clone_material(g, 'Rizzi_Detail_CLOTH', 'Rizzi_Decal_CLOTH')
    body['primitives'] = [
        body0.to_prim(g, mat_body), skin_prims[1], skin_prims[2], skin_prims[3], shoe_prim,
        Mesh.join([shell_with_rim(jacket, 0.006), shell_with_rim(boots, 0.006)]).to_prim(g, mat_outfit),
        Mesh.join([collar, pin]).to_prim(g, mat_detail),
        Mesh.join([badge, patch]).to_prim(g, mat_decal),
    ]
    tune_materials(g, body_shade_tex)
    add_expressions(g)
    write_meta(g)
    optimize(g)

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    g.save(OUT)
    print('wrote', OUT, os.path.getsize(OUT) // 1024, 'KiB')


if __name__ == '__main__':
    main()

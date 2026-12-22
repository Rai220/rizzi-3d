"""Procedural texture painting for Rizzi.

Textures are painted as functions of 3D rest-pose position (metres) that was baked into
UV space, so every panel line is designed directly on the body and stays continuous
across UV seams. Coordinates are the VRM0 rest pose: +Y up, the character faces -Z and
her left side is -X. `F` below is "frontness" (-z) and `X` is |x|.
"""
import io

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageFilter

# ---------------------------------------------------------------- palette (sRGB 0..1)
def rgb(h):
    return np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], np.float32) / 255

WHITE = rgb('#f3f0ea')
WHITE_LINE = rgb('#b9b6b6')
DARK = rgb('#33363b')
DARK2 = rgb('#282a2e')
DARK_HI = rgb('#474b52')
DARK_LINE = rgb('#1b1c1f')
CYAN = rgb('#4bb6c6')
GLOVE = rgb('#26272b')
SOLE = rgb('#232427')
RED = rgb('#e2472f')
RED_DARK = rgb('#b02f20')
INK = rgb('#26221f')


def ss(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def lerp(a, b, t):
    return a + (b - a) * t


class Canvas:
    """RGB float canvas with helpers that take signed-distance-like fields in metres."""

    def __init__(self, shape, base, aa=0.0007):
        self.c = np.empty(shape + (3,), np.float32)
        self.c[:] = base
        self.aa = aa

    def fill(self, color, d, mask=None, aa=None):
        """Blend colour where d < 0 (d: signed distance in metres)."""
        aa = self.aa if aa is None else aa
        a = 1 - ss(-aa, aa, d)
        if mask is not None:
            a = a * mask
        self.c += (np.asarray(color, np.float32) - self.c) * a[..., None]

    def line(self, color, d, width, mask=None, aa=None):
        """Line of total `width` centred on d == 0."""
        self.fill(color, np.abs(d) - width / 2, mask, aa)

    def blend(self, color, a):
        self.c += (np.asarray(color, np.float32) - self.c) * np.clip(a, 0, 1)[..., None]


def seg_mask(t, a, b, aa=0.002):
    """1 inside [a,b] along coordinate t (soft ends)."""
    return ss(a - aa, a + aa, t) * (1 - ss(b - aa, b + aa, t))


def piecewise(y, pts):
    ys = np.array([p[0] for p in pts], np.float32)
    vs = np.array([p[1] for p in pts], np.float32)
    o = np.argsort(ys)
    return np.interp(y, ys[o], vs[o])


# Skeleton-derived axes (rest pose, metres)
LEG_AXIS_X = [(0.861, 0.072), (0.498, 0.050), (0.092, 0.040)]
LEG_AXIS_F = [(0.861, 0.000), (0.498, -0.004), (0.092, -0.024)]
ARM_Y, ARM_F = 1.240, 0.0


def leg_coords(X, y, F):
    """Angle around the leg axis in degrees: 0 = outer side, 90 = front, 180 = inner, -90 = back; plus radius."""
    ax = piecewise(y, LEG_AXIS_X)
    af = piecewise(y, LEG_AXIS_F)
    dx, df = X - ax, F - af
    return np.degrees(np.arctan2(df, dx)), np.hypot(dx, df)


def arm_coords(y, F):
    """Angle around the arm axis in degrees (T-pose): 0 = front, 90 = top (outer side when the arm hangs), 180 = back."""
    dy, df = y - ARM_Y, F - ARM_F
    return np.degrees(np.arctan2(dy, df)), np.hypot(dy, df)


def paint_body(pos, prim, uvx, uvy, orig):
    """Undersuit painted onto the body skin texture. pos: (H,W,3); prim: (H,W) primitive id;
    orig: original texture (H,W,3) used where skin stays visible (neck)."""
    x, y, z = pos[..., 0], pos[..., 1], pos[..., 2]
    X, F = np.abs(x), -z
    cv = Canvas(x.shape, DARK)
    c = cv.c
    is_arm = ((uvx < 0.2393) | (uvx > 0.7607)) & (uvy < 0.497) & (prim == 0)
    is_leg = ((uvx < 0.2393) | (uvx > 0.7607)) & (uvy >= 0.497) & (prim == 0)
    is_torso = (prim == 0) & ~is_arm & ~is_leg
    is_foot, is_hand, is_head = prim == 1, prim == 2, prim == 3
    legf = (is_leg | is_foot).astype(np.float32)
    torsof = is_torso.astype(np.float32)

    # ------------------------------------------------------------------ torso
    # subtle lighter chest/abdomen centre panel bounded by princess seams
    seam_x = piecewise(y, [(0.96, 0.062), (1.03, 0.050), (1.12, 0.058), (1.20, 0.072), (1.27, 0.060)])
    front = ss(-0.01, 0.02, F)
    cv.fill(DARK_HI * 0.5 + DARK * 0.5, X - seam_x, torsof * front * seg_mask(y, 0.965, 1.262, 0.004))
    cv.line(DARK_LINE, X - seam_x, 0.0022, torsof * front * seg_mask(y, 0.965, 1.262))
    # chest plate (pentagon under the collar) + centre zip
    plate = np.maximum(X - 0.047, np.maximum(1.196 - y + X * 0.55, y - 1.262))
    cv.fill(DARK2, plate, torsof * front)
    cv.line(DARK_LINE, plate, 0.0022, torsof * front)
    cv.line(DARK_LINE, x, 0.0026, torsof * front * seg_mask(y, 1.222, 1.40))
    zip_tab = np.maximum(np.abs(x) - 0.0042, np.abs(y - 1.214) - 0.011)
    cv.fill(DARK_HI, zip_tab, torsof * front)
    # back: spine seam + shoulder-blade panel line
    back = ss(-0.01, 0.02, -F)
    cv.line(DARK_LINE, x, 0.0022, torsof * back * seg_mask(y, 0.97, 1.30))
    cv.line(DARK_LINE, X - piecewise(y, [(0.97, 0.070), (1.10, 0.060), (1.25, 0.085)]), 0.0022, torsof * back * seg_mask(y, 0.97, 1.25))
    # side panel (under the arm) slightly darker
    side = ss(0.2, 0.45, np.abs(np.arctan2(X, np.abs(F) + 1e-6)) / (np.pi / 2) - 0.45)
    cv.blend(DARK2, 0.55 * side * torsof * seg_mask(y, 0.97, 1.18, 0.01))

    # ------------------------------------------------------------------ belt
    belt_c = 0.948 - 0.012 * ss(-0.02, 0.10, F)          # dips slightly at the front
    belt_d = np.abs(y - belt_c) - 0.016
    beltm = torsof
    cv.fill(DARK2 * 0.85, belt_d, beltm)
    cv.line(DARK_LINE, belt_d, 0.002, beltm)
    cv.line(DARK_HI, np.abs(y - belt_c) - 0.0095, 0.0011, beltm)
    # sleek open-top U-clasp buckle (like the canon full-body reference)
    bk_out = np.maximum(np.abs(x) - 0.024, np.abs(y - (belt_c - 0.0015)) - 0.0125)
    bk_cut = np.maximum(np.abs(x) - 0.017, (belt_c - 0.0070) - y)
    bk_u = np.maximum(bk_out, -bk_cut)
    cv.fill(WHITE, bk_u, beltm * front)
    cv.line(DARK_LINE, bk_u, 0.0015, beltm * front)
    # belt loops
    for lx in (0.062, 0.098):
        cv.fill(DARK_HI, np.maximum(np.abs(X - lx) - 0.0045, np.abs(y - belt_c) - 0.0185), beltm * front)

    # ------------------------------------------------------------------ legs
    ang, _ = leg_coords(X, y, F)
    # white outer panel between a front and a back boundary angle (degrees), per height
    th_hi = piecewise(y, [(0.935, 50), (0.86, 60), (0.80, 73), (0.72, 92), (0.62, 114), (0.53, 132), (0.46, 148)])
    th_lo = piecewise(y, [(0.935, -60), (0.86, -68), (0.76, -92), (0.64, -118), (0.50, -150)])
    r_leg = piecewise(y, [(0.93, 0.085), (0.80, 0.085), (0.50, 0.055), (0.30, 0.050), (0.10, 0.035)])
    k = np.radians(1.0) * r_leg                           # metres per degree on the surface
    thigh_d = np.maximum(ang - th_hi, th_lo - ang) * k    # <0 inside the white panel
    below_belt = y < belt_c - 0.016
    thigh_zone = (is_leg & (y >= 0.465) & below_belt)
    hipside = is_torso & below_belt & (X > 0.02)          # the panel continues onto the hip
    # shin: white armor flowing continuously over the front of the knee, dark inner-knee V-notch
    shin_zone = is_leg & (y < 0.465)
    white_d = np.where(thigh_zone | hipside, thigh_d, np.where(shin_zone, -1.0, 1.0))
    knee_line = 0.448 + 0.055 * ss(95, 165, np.abs(ang))  # tapered dark inner-knee V-contour
    white_d = np.where(is_leg, np.minimum(white_d, (y - knee_line)), white_d)
    zone = (is_leg | hipside).astype(np.float32)
    cv.fill(WHITE, white_d, zone)
    cv.line(DARK_LINE, white_d, 0.0025, zone * (y > 0.16))
    # outer seam on the white panel + V-shaped white armor crease across the kneecap
    cv.line(WHITE_LINE, (ang + 8) * k, 0.0016, zone * seg_mask(y, 0.52, 0.90) * (white_d < -0.004))
    knee_v = y - (0.452 + 1.15 * np.abs(ang - 82) * k)
    cv.line(WHITE_LINE, knee_v, 0.0018, is_leg.astype(np.float32) * seg_mask(ang, 32, 128, 4.0) * (white_d < -0.003))
    # small dark inner/lower knee joint wedge (matching reference knee articulation)
    legm = is_leg.astype(np.float32)
    kw = np.maximum(np.abs(ang - 122) * k - piecewise(y, [(0.505, 0.013), (0.455, 0.016), (0.420, 0.0)]), 0.420 - y)
    kw = np.maximum(kw, y - 0.505)
    cv.fill(DARK, kw, legm)
    cv.line(DARK_LINE, kw, 0.0020, legm)
    # cyan accents along the front edge of the white thigh panel + hip dash
    cy_d = (ang - th_hi) * k + 0.011
    for ya, yb in ((0.610, 0.705), (0.842, 0.888)):
        cm = zone * seg_mask(y, ya, yb) * (white_d < 0)
        cv.line(CYAN, cy_d, 0.0052, cm)
        cv.line(DARK_LINE, np.abs(cy_d) - 0.0026, 0.0012, cm)
    # back of the knee / calf: dark flexible strip
    calf = np.maximum(np.abs(np.abs(ang + 90)) * k - piecewise(y, [(0.56, 0.028), (0.48, 0.032), (0.30, 0.019), (0.19, 0.012)]), 0.19 - y)
    calf = np.maximum(calf, y - 0.56)
    cv.fill(DARK, calf, legm)
    cv.line(DARK_LINE, calf, 0.0024, legm)
    # shin: crisp cyan line down the front crest into the boot tongue, thin grey seam on the inner side
    cv.line(CYAN, (ang - 76) * k, 0.0046, legm * seg_mask(y, 0.185, 0.435))
    cv.line(DARK_LINE, np.abs((ang - 76) * k) - 0.0023, 0.0011, legm * seg_mask(y, 0.185, 0.435))
    cv.line(WHITE_LINE, (np.abs(ang) - 150) * k, 0.0016, legm * seg_mask(y, 0.19, 0.45))
    # ankle joint (mostly hidden by the boot shaft)
    ank = np.abs(y - 0.165) - 0.012
    cv.fill(DARK, ank, legm)
    cv.line(DARK_LINE, ank, 0.002, legm)
    cv.fill(WHITE, y - 0.150, (is_leg | is_foot).astype(np.float32))

    # ------------------------------------------------------------------ arms (hidden under the jacket) & gloves
    c[is_arm] = DARK
    handf = is_hand.astype(np.float32)
    c[is_hand] = GLOVE
    aang, _ = arm_coords(y, F)
    cv.fill(CYAN, np.abs(X - 0.5545) - 0.0045, handf)             # cuff ring
    cv.line(DARK_LINE, np.abs(X - 0.5545) - 0.0045, 0.0014, handf)
    top = ss(0.0, 0.006, y - 1.239)
    plate = np.maximum(np.abs(X - 0.586) - 0.017, np.abs(F - 0.010) - 0.019)
    cv.fill(WHITE, plate, handf * top)
    cv.line(DARK_LINE, plate, 0.0016, handf * top)
    cv.fill(CYAN, np.maximum(np.abs(X - 0.580) - 0.006, np.abs(F - 0.010) - 0.011), handf * top)
    # knuckle seam
    cv.line(DARK_HI, X - 0.607, 0.0014, handf * top)

    # ------------------------------------------------------------------ neck: skin above the collar
    collar_top = 1.3215 + 0.16 * z + 0.0 * X
    skin = ss(-0.0006, 0.0006, y - collar_top) * (is_torso | is_head)
    # collar rim
    cv.line(DARK_HI, y - (collar_top - 0.0045), 0.0016, (is_torso | is_head).astype(np.float32))
    cv.line(DARK_LINE, x, 0.0024, (is_torso | is_head) * front * seg_mask(y, 1.25, 1.33))
    out = c * (1 - skin[..., None]) + orig * skin[..., None]
    # dark line at the collar edge
    edge = 1 - ss(0.0, 0.0012, np.abs(y - collar_top))
    out = out * (1 - 0.75 * edge[..., None] * ((is_torso | is_head))[..., None])
    return out, skin


def shade_of(col, skin):
    """MToon shade (shadow-side) texture: warm on skin, cool lavender on cloth, like cel-shaded anime."""
    lum = (col[..., 0] * np.float32(0.299) + col[..., 1] * np.float32(0.587) + col[..., 2] * np.float32(0.114))[..., None]
    cloth = col * lerp(np.array([0.74, 0.74, 0.84], np.float32), np.array([0.80, 0.81, 0.91], np.float32), ss(0.3, 0.8, lum))
    warm = col * np.array([0.98, 0.83, 0.80], np.float32)
    return lerp(cloth, warm, skin[..., None])


def paint_jacket(pos, prim, uvx, uvy, P):
    """Jacket shell texture; shares the body's UV layout (the shell is an offset of the body)."""
    x, y, z = pos[..., 0], pos[..., 1], pos[..., 2]
    X, F = np.abs(x), -z
    cv = Canvas(x.shape, WHITE)
    is_arm = ((uvx < 0.2393) | (uvx > 0.7607)) & (uvy < 0.497) & (prim == 0)
    is_torso = (prim == 0) & ~is_arm & (uvy < 0.66)
    armf, torsof = is_arm.astype(np.float32), is_torso.astype(np.float32)
    upper = (is_arm | is_torso).astype(np.float32)
    f0 = P['f0'](y)
    front = ss(-0.012, 0.012, F)
    back = 1 - front
    hem, open_x = P['hem_y'](X, F), P['open_x'](y)

    # ---- torso -----------------------------------------------------------
    # lapel seam + notch line on both lapels
    lap_x = open_x + piecewise(y, [(1.00, 0.017), (1.18, 0.022), (1.238, 0.034), (1.28, 0.018)])
    cv.line(WHITE_LINE, X - lap_x, 0.0018, torsof * front * (y < 1.29))
    notch = (y - 1.242) - 0.55 * (X - (open_x + 0.002))
    cv.line(WHITE_LINE, notch, 0.0016, torsof * front * seg_mask(X, open_x, open_x + 0.032))
    cv.line(WHITE_LINE, y - (hem + 0.013), 0.0018, torsof)
    # princess seams front and back
    cv.line(WHITE_LINE, X - piecewise(y, [(1.00, 0.060), (1.15, 0.070), (1.27, 0.090)]), 0.0016, torsof * back * seg_mask(y, 0.9, 1.275))
    cv.line(WHITE_LINE, x, 0.0016, torsof * back * (y < 1.31))
    # dark side panel under the arm with a cyan block near the hem
    side_s = np.arctan2(F - f0 + 0.012, X) * 0.10          # arc length from the side line (m), + = towards the front
    side_w = piecewise(y, [(1.00, 0.034), (1.10, 0.030), (1.185, 0.020)])
    side_d = np.abs(side_s) - side_w
    side_m = torsof * (X > 0.04) * seg_mask(y, 0.90, 1.19, 0.003)
    cv.fill(DARK, side_d, side_m)
    cv.line(DARK_LINE, side_d, 0.0022, side_m)
    cy = np.maximum(np.abs(side_s - side_w - 0.0075) - 0.0038, np.abs(y - (hem + 0.052)) - 0.022)
    cv.fill(CYAN, cy, torsof * (X > 0.04))
    cv.line(DARK_LINE, cy, 0.0012, torsof * (X > 0.04))
    # shoulder yoke: dark band on top of the shoulder with a cyan front edge
    yoke_c = 0.006 - 0.05 * (X - 0.06)
    yoke = np.maximum(np.maximum(np.abs(F - yoke_c) - 0.019, 0.045 - X), X - 0.128)
    yoke_m = upper * (y > 1.24)
    cv.fill(DARK, yoke, yoke_m)
    cv.line(DARK_LINE, yoke, 0.0022, yoke_m)
    cyl = np.maximum(np.maximum(np.abs(F - (yoke_c + 0.0275)) - 0.0034, 0.052 - X), X - 0.128)
    cv.fill(CYAN, cyl, yoke_m)
    cv.line(DARK_LINE, cyl, 0.0012, yoke_m)
    # cyan lapel tab on her LEFT side (x < 0), directly above the RIZZI badge (canon reference)
    u_lap = (X - 0.072) * 0.84 + (y - 1.223) * 0.54
    v_lap = -(X - 0.072) * 0.54 + (y - 1.223) * 0.84
    ch = np.maximum(np.abs(u_lap) - 0.0062, np.abs(v_lap) - 0.0038)
    cv.fill(CYAN, ch, torsof * front * (x < 0))
    cv.line(DARK_LINE, ch, 0.0012, torsof * front * (x < 0))

    # ---- sleeves -----------------------------------------------------------
    aang, _ = arm_coords(y, F)                              # 0 front, 90 top (outer), +-180 back, -90 underside (inner)
    ra = piecewise(X, [(0.10, 0.046), (0.30, 0.040), (0.54, 0.030)])
    ka = np.radians(1.0) * ra
    # dark inner-underside sleeve panel (visible on bent/inner arm) with sleek cyan trim along its front border
    ang_in = ((aang + 112 + 180) % 360) - 180               # 0 along inner-back (-112 deg)
    in_w = piecewise(X, [(0.14, 0.032), (0.32, 0.025), (0.50, 0.019)])
    back_d = np.abs(ang_in) * ka - in_w
    sm = armf * seg_mask(X, 0.148, 0.510, 0.003)
    cv.fill(DARK, back_d, sm)
    cv.line(DARK_LINE, back_d, 0.0022, sm)
    cyd = (ang_in * ka - in_w) - 0.0070                     # cyan stripe along the front-inner border
    cv.line(CYAN, cyd, 0.0044, sm)
    cv.line(DARK_LINE, np.abs(cyd) - 0.0022, 0.0011, sm)
    # clean armhole seam (leaving the white outer shoulder around the crab emblem uncluttered)
    cv.line(WHITE_LINE, X - 0.136, 0.0018, armf)
    # elbow seam, cuff
    cv.line(WHITE_LINE, X - 0.335, 0.0016, armf * (back_d > 0.004))
    cuff = X - 0.512
    cv.line(WHITE_LINE, cuff, 0.0018, armf)
    cuff_plate = np.maximum(np.abs(aang - 82) * ka - 0.013, np.abs(X - 0.494) - 0.015)
    cv.fill(DARK, cuff_plate, armf)
    cv.line(DARK_LINE, cuff_plate, 0.0018, armf)
    cv.fill(CYAN, np.maximum(np.abs(aang - 82) * ka - 0.0075, np.abs(X - 0.498) - 0.0070), armf)
    return cv.c


def paint_shoe(pos):
    """Boot foot: white armor upper, sculpted dark sole + heel step, dark instep tongue, cyan heel accent."""
    x, y, z = pos[..., 0], pos[..., 1], pos[..., 2]
    X, F = np.abs(x), -z
    cv = Canvas(x.shape, WHITE)
    sx = X - (0.036 + 0.038 * np.clip(F + 0.04, 0, 0.16))   # >0 outer side of foot, <0 inner arch side
    # sculpted sole: raised heel block, subtle arch dip, sturdy toe bumper
    sole_h = 0.020 + 0.010 * ss(0.005, -0.022, F) - 0.003 * seg_mask(F, 0.002, 0.042, 0.008) + 0.005 * ss(0.098, 0.112, F)
    sole = y - sole_h
    cv.fill(SOLE, sole)
    cv.line(DARK_LINE, sole, 0.0020)
    cv.line(DARK_HI, y - (sole_h * 0.58), 0.0014, (sole < -0.002).astype(np.float32))
    # toe cap armor seam, centre instep seam and lateral counter seam
    up_m = (sole > 0.002).astype(np.float32)
    cv.line(WHITE_LINE, F - (0.068 - 0.35 * np.abs(sx)), 0.0017, up_m)
    cv.line(WHITE_LINE, sx, 0.0015, up_m * seg_mask(F, 0.005, 0.066))
    cv.line(WHITE_LINE, F - (-0.015 - 0.35 * (y - 0.03)), 0.0016, up_m * (np.abs(sx) > 0.012))
    # dark back heel spine + small cyan outer heel tab
    heel_sp = np.maximum(np.abs(sx) - 0.009, F - (-0.056))
    cv.fill(DARK, heel_sp, up_m * (y > 0.032))
    cv.line(DARK_LINE, heel_sp, 0.0018, up_m * (y > 0.032))
    cy_tab = np.maximum(np.abs(F - (-0.036)) - 0.011, np.abs(y - 0.043) - 0.0045)
    cv.fill(CYAN, cy_tab, up_m * (sx > 0.014))
    cv.line(DARK_LINE, cy_tab, 0.0012, up_m * (sx > 0.014))
    return cv.c


# ---------------------------------------------------------------- flat-art helpers
def _font(size):
    for p in ('/System/Library/Fonts/Supplemental/Arial Bold.ttf', '/System/Library/Fonts/Helvetica.ttc',
              '/Library/Fonts/Arial Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'):
        try:
            return ImageFont.truetype(p, size)
        except OSError:
            continue
    return ImageFont.load_default()


def u8(c):
    return tuple(int(round(float(v) * 255)) for v in c)


def badge_art(w=640, h=256):
    """RIZZI name badge (opaque rounded rectangle on transparent)."""
    s = 4
    im = Image.new('RGBA', (w * s, h * s), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    r = 34 * s
    d.rounded_rectangle([6 * s, 6 * s, (w - 6) * s, (h - 6) * s], r, fill=u8(INK) + (255,))
    d.rounded_rectangle([20 * s, 20 * s, (w - 20) * s, (h - 20) * s], r - 12 * s, fill=u8(rgb('#fbfaf7')) + (255,))
    f = _font(150 * s)
    bb = d.textbbox((0, 0), 'RIZZI', font=f)
    d.text(((w * s - (bb[2] - bb[0])) / 2 - bb[0], (h * s - (bb[3] - bb[1])) / 2 - bb[1]), 'RIZZI', font=f, fill=u8(INK) + (255,))
    return im.resize((w, h), Image.LANCZOS)


def crab_art(size=512, outline=0.012):
    """Flat red crab emblem (sleeve patch) on transparent: claws up, three legs a side."""
    s = 4
    S = size * s

    def layer(grow, col):
        im = Image.new('L', (S, S), 0)
        d = ImageDraw.Draw(im)

        def ell(cx, cy, rx, ry, fill=255):
            d.ellipse([(cx - rx - grow) * S, (cy - ry - grow) * S, (cx + rx + grow) * S, (cy + ry + grow) * S], fill=fill)

        def limb(pts, wdt):
            pts = [(px * S, py * S) for px, py in pts]
            d.line(pts, fill=255, width=int((wdt + 2 * grow) * S), joint='curve')
            rr = (wdt / 2 + grow) * S
            for px, py in pts:
                d.ellipse([px - rr, py - rr, px + rr, py + rr], fill=255)
        ell(0.5, 0.62, 0.205, 0.150)
        for sx in (-1, 1):
            cx = lambda v: 0.5 + sx * v
            limb([(cx(0.15), 0.53), (cx(0.27), 0.44), (cx(0.285), 0.36)], 0.046)
            ell(cx(0.275), 0.235, 0.105, 0.125)
            for a, b, c2 in (((0.17, 0.60), (0.31, 0.555), (0.385, 0.615)),
                             ((0.19, 0.665), (0.33, 0.665), (0.395, 0.745)),
                             ((0.17, 0.72), (0.29, 0.775), (0.335, 0.865))):
                limb([(cx(a[0]), a[1]), (cx(b[0]), b[1]), (cx(c2[0]), c2[1])], 0.038)
        if grow == 0:      # pincer gap: wedge opening up and inwards
            for sx in (-1, 1):
                c = 0.5 + sx * 0.275
                d.polygon([((c - sx * 0.012) * S, 0.262 * S), ((c - sx * 0.120) * S, 0.085 * S), ((c - sx * 0.012) * S, 0.075 * S)], fill=0)
        return im
    im = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    if outline:
        im.paste(Image.new('RGBA', (S, S), u8(RED_DARK * 0.55) + (255,)), (0, 0), layer(outline, 0))
    im.paste(Image.new('RGBA', (S, S), u8(RED) + (255,)), (0, 0), layer(0.0, 0))
    return im.resize((size, size), Image.LANCZOS)


def png_bytes(img):
    b = io.BytesIO()
    img.save(b, 'PNG', optimize=True)
    return b.getvalue()


def to_image(rgbf, alpha=None):
    a = np.clip(rgbf * 255 + 0.5, 0, 255).astype(np.uint8)
    im = Image.fromarray(a, 'RGB')
    if alpha is not None:
        im.putalpha(Image.fromarray(np.clip(alpha * 255 + 0.5, 0, 255).astype(np.uint8), 'L'))
    return im


def finish(rgbf, mask, size, pad=12, bg=None):
    """Mask-aware downsample of a supersampled painting, then edge padding (dilation)."""
    H = rgbf.shape[0]
    f = H // size
    m = mask.astype(np.float32)
    if f > 1:
        col = (rgbf * m[..., None]).reshape(size, f, size, f, 3).sum((1, 3))
        cnt = m.reshape(size, f, size, f).sum((1, 3))
    else:
        col, cnt = rgbf * m[..., None], m
    ok = cnt > 0
    col = np.where(ok[..., None], col / np.maximum(cnt, 1e-6)[..., None], 0)
    for _ in range(pad):
        acc = np.zeros_like(col)
        n = np.zeros(ok.shape, np.float32)
        for dy, dx in ((0, 1), (0, -1), (1, 0), (-1, 0), (1, 1), (1, -1), (-1, 1), (-1, -1)):
            sh = np.roll(np.roll(col, dy, 0), dx, 1)
            so = np.roll(np.roll(ok, dy, 0), dx, 1)
            acc += sh * so[..., None]
            n += so
        new = ~ok & (n > 0)
        col[new] = acc[new] / n[new][:, None]
        ok = ok | new
    if bg is not None:
        col[~ok] = bg
    return col, ok

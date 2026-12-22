// Subtle anime dust puffs and cyan water ripples for the playground.
// Zero per-frame allocations: pre-pooled sprites and expanding ring meshes.
import * as THREE from 'three';

function makeSoftDotTexture() {
  const n = 32;
  const data = new Uint8Array(n * n * 4);
  const half = (n - 1) * 0.5;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const r = Math.hypot(x - half, y - half) / half;
      const a = Math.max(0, 1 - r * r);
      const i = (y * n + x) * 4;
      data[i] = 250;
      data[i + 1] = 252;
      data[i + 2] = 252;
      data[i + 3] = Math.round(255 * a * a);
    }
  }
  const tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export class PlaygroundFX {
  constructor() {
    this.group = new THREE.Group();
    this.group.name = 'playground-fx';
    this.puffs = [];
    this.ripples = [];
    this.trailT = 0;

    const tex = makeSoftDotTexture();
    for (let i = 0; i < 36; i++) {
      const mat = new THREE.SpriteMaterial({
        map: tex,
        color: 0xe6ecea,
        transparent: true,
        opacity: 0,
        depthWrite: false,
      });
      const sp = new THREE.Sprite(mat);
      sp.visible = false;
      sp.renderOrder = 4;
      this.group.add(sp);
      this.puffs.push({ mesh: sp, age: 1, life: 1, vx: 0, vy: 0, vz: 0, s0: 0.1, s1: 0.3, alpha: 0.4 });
    }

    const ringGeo = new THREE.RingGeometry(0.74, 1.0, 32);
    ringGeo.rotateX(-Math.PI / 2);
    for (let i = 0; i < 20; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xcff6ff,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const m = new THREE.Mesh(ringGeo, mat);
      m.visible = false;
      m.renderOrder = 4;
      this.group.add(m);
      this.ripples.push({ mesh: m, age: 1, life: 1, r0: 0.14, r1: 0.9, alpha: 0.55 });
    }
  }

  spawnPuff(x, y, z, opts = {}) {
    let slot = this.puffs.find((p) => !p.mesh.visible);
    if (!slot) slot = this.puffs[0];
    slot.age = 0;
    slot.life = opts.life ?? (0.38 + Math.random() * 0.22);
    slot.vx = opts.vx ?? (Math.random() - 0.5) * 0.6;
    slot.vy = opts.vy ?? (0.22 + Math.random() * 0.32);
    slot.vz = opts.vz ?? (Math.random() - 0.5) * 0.6;
    slot.s0 = opts.s0 ?? 0.09;
    slot.s1 = opts.s1 ?? 0.34;
    slot.alpha = opts.alpha ?? 0.42;
    slot.mesh.material.color.setHex(opts.color ?? 0xe4eae8);
    slot.mesh.position.set(x, y, z);
    slot.mesh.scale.setScalar(slot.s0);
    slot.mesh.material.opacity = slot.alpha;
    slot.mesh.visible = true;
  }

  spawnRipple(x, y, z, r0 = 0.15, r1 = 0.95, life = 0.95, alpha = 0.58) {
    let slot = this.ripples.find((r) => !r.mesh.visible);
    if (!slot) slot = this.ripples[0];
    slot.age = 0;
    slot.life = life;
    slot.r0 = r0;
    slot.r1 = r1;
    slot.alpha = alpha;
    slot.mesh.position.set(x, y + 0.014, z);
    slot.mesh.scale.setScalar(r0);
    slot.mesh.material.opacity = alpha;
    slot.mesh.visible = true;
  }

  emit(ev, hero) {
    if (ev.type === 'step') {
      if ((hero?.waterDepth ?? 0) > 0.04) {
        const wy = hero.world.waterAt?.(ev.x, ev.z) ?? ev.y;
        this.spawnRipple(ev.x, wy, ev.z, 0.10, 0.55 + Math.min(0.4, (ev.speed ?? 1) * 0.12), 0.72, 0.45);
      } else if ((ev.speed ?? 0) > 3.5) {
        this.spawnPuff(ev.x, ev.y + 0.04, ev.z, { s0: 0.07, s1: 0.24, alpha: 0.30, life: 0.34, vy: 0.18 });
      }
      return;
    }

    if (ev.type === 'land') {
      if ((hero?.waterDepth ?? 0) > 0.04) {
        const wy = hero.world.waterAt?.(ev.x, ev.z) ?? ev.y;
        this.spawnRipple(ev.x, wy, ev.z, 0.16, 1.05, 0.95, 0.62);
        return;
      }
      const k = Math.min(1, Math.max(0.2, ((ev.v ?? 2.5) - 1.0) / 5.5));
      const n = Math.round(3 + 5 * k);
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2 + Math.random() * 0.4;
        const spd = (0.45 + 0.85 * k) * (0.7 + Math.random() * 0.5);
        this.spawnPuff(ev.x + Math.cos(a) * 0.1, ev.y + 0.05, ev.z + Math.sin(a) * 0.1, {
          vx: Math.cos(a) * spd,
          vz: Math.sin(a) * spd,
          vy: 0.15 + 0.22 * k,
          s0: 0.09 + 0.05 * k,
          s1: 0.28 + 0.22 * k,
          alpha: 0.30 + 0.22 * k,
          life: 0.38 + 0.24 * k,
        });
      }
      return;
    }

    if (ev.type === 'vault') {
      for (let i = 0; i < 3; i++) {
        this.spawnPuff(ev.x + (Math.random() - 0.5) * 0.18, ev.y + 0.04, ev.z + (Math.random() - 0.5) * 0.18, {
          s0: 0.07, s1: 0.24, alpha: 0.32, life: 0.34,
        });
      }
      return;
    }

    if (ev.type === 'wade') {
      this.spawnRipple(ev.x, ev.y, ev.z, 0.16, 0.88 + Math.min(0.4, (ev.speed ?? 1) * 0.16), 0.92, 0.52);
      return;
    }

    if (ev.type === 'splash') {
      const big = !!ev.big;
      this.spawnRipple(ev.x, ev.y, ev.z, 0.18, big ? 1.45 : 1.05, big ? 1.15 : 0.9, 0.72);
      this.spawnRipple(ev.x, ev.y, ev.z, 0.10, big ? 0.92 : 0.68, big ? 0.82 : 0.65, 0.52);
      const drops = big ? 6 : 3;
      for (let i = 0; i < drops; i++) {
        const a = (i / drops) * Math.PI * 2 + Math.random() * 0.5;
        const r = 0.45 + Math.random() * 0.55;
        this.spawnPuff(ev.x, ev.y + 0.06, ev.z, {
          vx: Math.cos(a) * r,
          vz: Math.sin(a) * r,
          vy: (big ? 1.35 : 0.85) + Math.random() * 0.45,
          s0: 0.07,
          s1: 0.18,
          alpha: 0.62,
          life: 0.42,
          color: 0xd9f9ff,
        });
      }
    }
  }

  update(dt, hero) {
    // Continuous subtle dust trail during slide or roll on dry ground
    if (hero && (hero.state === 'slide' || hero.state === 'roll') && (hero.waterDepth ?? 0) < 0.02) {
      this.trailT -= dt;
      if (this.trailT <= 0) {
        this.trailT = 0.055;
        const p = hero.position;
        this.spawnPuff(p.x + (Math.random() - 0.5) * 0.18, p.y + 0.05, p.z + (Math.random() - 0.5) * 0.18, {
          s0: 0.09, s1: 0.30, alpha: 0.32, life: 0.36, vy: 0.18,
        });
      }
    }

    for (const p of this.puffs) {
      if (!p.mesh.visible) continue;
      p.age += dt;
      if (p.age >= p.life) {
        p.mesh.visible = false;
        continue;
      }
      const u = p.age / p.life;
      const ease = 1 - (1 - u) * (1 - u);
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      p.vx *= Math.exp(-dt * 3.5);
      p.vz *= Math.exp(-dt * 3.5);
      p.mesh.scale.setScalar(p.s0 + (p.s1 - p.s0) * ease);
      p.mesh.material.opacity = p.alpha * (1 - u) * (1 - u * 0.5);
    }

    for (const r of this.ripples) {
      if (!r.mesh.visible) continue;
      r.age += dt;
      if (r.age >= r.life) {
        r.mesh.visible = false;
        continue;
      }
      const u = r.age / r.life;
      const ease = 1 - Math.pow(1 - u, 2.2);
      r.mesh.scale.setScalar(r.r0 + (r.r1 - r.r0) * ease);
      r.mesh.material.opacity = r.alpha * (1 - u) * (1 - u);
    }
  }
}

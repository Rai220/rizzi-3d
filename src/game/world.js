// Test course for the character: every surface exists twice, as a three.js mesh and as a
// Rapier collider built from the same numbers, so what she walks on is what you see.
import * as THREE from 'three';

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Height of the hill field (metres) at local coordinates u,v in [0,1]. */
export function hillHeight(u, v) {
  const edge = Math.min(u, 1 - u, v, 1 - v);
  const fade = THREE.MathUtils.smoothstep(edge, 0.0, 0.22);
  const h = 0.55 * Math.sin(u * 7.3 + 0.6) * Math.cos(v * 6.1 - 0.4) + 0.38 * Math.sin(u * 15.7 + v * 9.2) + 0.22 * Math.cos(v * 21.0 - u * 6.5) + 0.75;
  const mound = 1.5 * Math.exp(-((u - 0.62) ** 2 + (v - 0.38) ** 2) / 0.02);
  return Math.max(0, (h * 0.75 + mound) * fade);
}

/** The course as plain data (also used by the headless tests and the Blender preview). */
export function describeWorld() {
  const boxes = []; // { p:[x,y,z] centre, s:[w,h,d], q?:[x,y,z,w], color, dynamic?, mass? }
  const box = (x, y, z, w, h, d, o = {}) => boxes.push({ p: [x, y, z], s: [w, h, d], ...o });
  const quat = (ax, ay, az, ang) => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(ax, ay, az).normalize(), ang).toArray();
  const WHITE = 0xf2efea, DARK = 0x3a3d43, CYAN = 0x4bb6c6, SAND = 0xe6e1da;

  // Main ground (90x90 m, top at y = 0) tiled seamlessly around the 10x10 m sunken pool [-20..-10] x [-19..-9]
  box(17.5, -0.5, 0, 55, 1, 90, { color: SAND, floor: true });
  box(-32.5, -0.5, 0, 25, 1, 90, { color: SAND, floor: true });
  box(-15, -0.5, 18, 10, 1, 54, { color: SAND, floor: true });
  box(-15, -0.5, -32, 10, 1, 26, { color: SAND, floor: true });

  // --- sunken tech pool (x in [-20, -10], z in [-19, -9], water surface at y = -0.06) --------
  const pool = { x0: -20, x1: -10, z0: -19, z1: -9, surface: -0.06, bottom: -1.85 };
  box(-15, -2.05, -14, 10.6, 0.4, 10.6, { color: 0xbfe3ea, floor: true });      // pool floor at y = -1.85
  box(-20.15, -0.92, -14, 0.3, 1.92, 10.6, { color: WHITE });                    // west wall
  box(-9.85, -0.92, -14, 0.3, 1.92, 10.6, { color: WHITE });                     // east wall
  box(-15, -0.92, -19.15, 10.6, 1.92, 0.3, { color: WHITE });                    // south wall
  box(-15, -1.30, -8.85, 10.6, 1.16, 0.3, { color: WHITE });                     // north lower wall under steps
  // broad wading steps descending from z = -9.0 into the deep end
  const pSteps = [[-0.18, -9.35, 0.7], [-0.36, -10.05, 0.7], [-0.55, -10.75, 0.7], [-0.78, -11.45, 0.7]];
  pSteps.forEach(([topY, cz, d], i) => {
    const h = topY - pool.bottom;
    box(-15, pool.bottom + h / 2, cz, 9.7, h, d, { color: i % 2 ? WHITE : CYAN });
  });

  // --- stairs up to a platform, ramp back down -------------------------------
  const rise = 0.17, run = 0.32, steps = 8, z0 = 4;
  for (let i = 0; i < steps; i++) {
    const h = rise * (i + 1);
    const zs = z0 + run * i;
    box(0, h / 2, zs + (run * (steps - i)) / 2, 3, h, run * (steps - i), { color: i % 2 ? WHITE : 0xe9e6e1 });
  }
  const top = rise * steps, pz = z0 + run * steps;
  box(0, top / 2, pz + 2, 3, top, 4, { color: WHITE });
  const len = Math.hypot(4.2, top), ang = Math.atan2(top, 4.2);
  box(1.5 + 2.1 - 0.1 * Math.sin(ang), top / 2 - 0.1 * Math.cos(ang), pz + 2, len, 0.2, 2.6, { q: quat(0, 0, 1, -ang), color: CYAN });
  // ... and a second flight from that platform up to a tower: 2.55 m, open on three sides, to jump down from
  // (the first platform is 1.36 m: a landing in a squat; from the tower the hands go to the ground as well)
  const steps2 = 7, z1 = pz + 4;
  for (let i = 0; i < steps2; i++) {
    const h = top + rise * (i + 1);
    box(0, h / 2, z1 + run * i + (run * (steps2 - i)) / 2, 3, h, run * (steps2 - i), { color: i % 2 ? WHITE : 0xe9e6e1 });
  }
  const top2 = top + rise * steps2;
  box(0, top2 / 2, z1 + run * steps2 + 1.5, 3, top2, 3, { color: CYAN });

  // --- ledges to climb: 0.5 / 0.75 / 1.0 / 1.25 m, then a long 1 m wall ----------
  [0.5, 0.75, 1.0, 1.25].forEach((h, i) => box(-6.5, h / 2, -1 + i * 2.4, 2.4, h, 2.4, { color: i % 2 ? WHITE : DARK, ledge: h }));
  box(-11, 0.5, 3, 1.2, 1.0, 9, { color: DARK, ledge: 1.0 });
  box(-13.4, 0.9, 3, 2.4, 1.8, 9, { color: WHITE });

  // --- slopes: 12, 25 and (too steep to walk up) 52 degrees ------------------
  [12, 25, 52].forEach((deg, i) => {
    const a = (deg * Math.PI) / 180, L = 5;
    const cx = -4 + i * 3.2, zLow = -12.5; // the ramp rises towards -Z, its lower edge sits on the ground at zLow
    box(cx, (Math.sin(a) * L) / 2 - 0.1 * Math.cos(a), zLow - (Math.cos(a) * L) / 2 - 0.1 * Math.sin(a), 2.8, 0.2, L, { q: quat(1, 0, 0, a), color: [WHITE, CYAN, DARK][i], slope: deg });
  });

  // --- rubble: low tilted slabs and bumps, the foot-placement test -------------
  const r = rng(7);
  for (let i = 0; i < 46; i++) {
    const x = -5 + r() * 10, z = -10.5 + r() * 6.5;
    const w = 0.7 + r() * 1.1, d = 0.7 + r() * 1.1, h = 0.1 + r() * 0.16;
    const tilt = (r() - 0.5) * 0.36, tilt2 = (r() - 0.5) * 0.36, yaw = r() * Math.PI;
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(tilt, yaw, tilt2, 'YXZ')).toArray();
    box(x, h / 2 - 0.03 + r() * 0.1, z, w, h, d, { q, color: [WHITE, 0xe3dfd9, 0xd4d7da][i % 3] });
  }

  // --- kerbs: a 10 cm and a 25 cm threshold she has to walk over without stopping ----------
  box(8, 0.05, -12, 6, 0.1, 0.35, { color: CYAN });
  box(8, 0.125, -13.5, 6, 0.25, 0.35, { color: DARK });

  // --- low gate (1.14 m clearance) to crouch-walk or power-slide under ----------------------
  box(-9.6, 0.66, -5.0, 0.24, 1.32, 0.4, { color: DARK });
  box(-6.8, 0.66, -5.0, 0.24, 1.32, 0.4, { color: DARK });
  box(-8.2, 1.23, -5.0, 3.04, 0.18, 0.44, { color: CYAN });

  // --- parkour vault barriers (thin walls with open landing space behind), bench & holo-console ---
  box(-6.5, 0.39, 10.6, 2.6, 0.78, 0.26, { color: CYAN, vault: 0.78 });
  box(-6.5, 0.47, 14.4, 2.6, 0.94, 0.26, { color: DARK, vault: 0.94 });
  box(-3.7, 0.25, 10.6, 1.8, 0.50, 0.62, { color: WHITE, bench: true });         // 0.50 m bench to sit on
  box(-3.7, 0.52, 12.2, 0.68, 1.04, 0.48, { color: DARK, console: true });       // tech terminal pedestal

  // --- balance beam & moving platform course (x = -10.5, z = 10..24) -------------------------
  box(-10.5, 0.26, 10.2, 1.8, 0.52, 1.6, { color: WHITE });                      // entry deck (0.52 m: auto step-up)
  box(-10.5, 0.26, 13.0, 0.24, 0.52, 4.0, { color: CYAN, beam: true });          // 24 cm narrow balance beam
  box(-10.5, 0.26, 15.8, 1.8, 0.52, 1.6, { color: WHITE });                      // mid deck before moving ferry
  box(-10.5, 0.675, 23.2, 2.2, 1.35, 2.0, { color: CYAN });                      // high end deck (1.35 m)
  const platforms = [
    {
      size: [2.0, 0.22, 2.0],
      color: DARK,
      at: (t) => {
        const u = 0.5 - 0.5 * Math.cos(t * 0.85);
        return { x: -10.5, y: 0.41 + 0.83 * u, z: 17.75 + 3.55 * u };
      },
    },
  ];

  // --- things to push / pick up & throw ------------------------------------------------------
  box(2.6, 0.3, 1.4, 0.6, 0.6, 0.6, { color: CYAN, dynamic: true, mass: 12 });
  box(3.4, 0.3, 2.3, 0.6, 0.6, 0.6, { color: DARK, dynamic: true, mass: 12 });
  box(2.9, 0.9, 1.8, 0.5, 0.5, 0.5, { color: WHITE, dynamic: true, mass: 6 });
  box(-4.2, 0.21, 9.1, 0.42, 0.42, 0.42, { color: CYAN, dynamic: true, mass: 4 });
  const balls = [
    { p: [3.6, 0.35, 0.2], r: 0.35, color: 0xe2472f, mass: 4 },
    { p: [1.9, 0.25, 3.0], r: 0.25, color: CYAN, mass: 2 },
    { p: [-3.3, 0.22, 9.1], r: 0.22, color: 0xe2472f, mass: 2 },
  ];

  // --- rolling hills (height field) ---------------------------------------------
  const hills = { x0: 5.5, z0: -9, size: 18, n: 72 };
  return { boxes, balls, hills, pool, platforms, spawn: [0, 0, 0] };
}

function gridTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 512;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, 512, 512);
  g.strokeStyle = 'rgba(40,60,80,0.10)';
  g.lineWidth = 2;
  for (let i = 0; i <= 4; i++) {
    g.beginPath(); g.moveTo(i * 128, 0); g.lineTo(i * 128, 512); g.stroke();
    g.beginPath(); g.moveTo(0, i * 128); g.lineTo(512, i * 128); g.stroke();
  }
  g.strokeStyle = 'rgba(40,110,130,0.42)';
  g.lineWidth = 5;
  g.strokeRect(0, 0, 512, 512);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** UVs in metres (planar per face), so the 1 m grid texture reads as a ruler on every surface. */
function worldUV(geo) {
  const p = geo.attributes.position, n = geo.attributes.normal;
  const uv = new Float32Array(p.count * 2);
  for (let i = 0; i < p.count; i++) {
    const ax = Math.abs(n.getX(i)), ay = Math.abs(n.getY(i)), az = Math.abs(n.getZ(i));
    if (ay >= ax && ay >= az) { uv[i * 2] = p.getX(i); uv[i * 2 + 1] = p.getZ(i); }
    else if (ax >= az) { uv[i * 2] = p.getZ(i); uv[i * 2 + 1] = p.getY(i); }
    else { uv[i * 2] = p.getX(i); uv[i * 2 + 1] = p.getY(i); }
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return geo;
}

export function hillGeometry(h) {
  const { x0, z0, size, n } = h;
  const pos = [], idx = [];
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) pos.push(x0 + (i / n) * size, hillHeight(i / n, j / n), z0 + (j / n) * size);
  }
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  return { positions: new Float32Array(pos), indices: new Uint32Array(idx) };
}

/**
 * @param RAPIER initialised rapier module
 * @param visual build three.js meshes too (false in headless tests)
 */
export function buildWorld(RAPIER, visual = true) {
  const desc = describeWorld();
  const physics = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const group = new THREE.Group();
  const dynamic = []; // { body, mesh, kind, size, radius, mass, collider }
  const platforms = []; // { body, collider, mesh, at, pos, delta }
  const tex = visual ? gridTexture() : null;
  const mat = (color) => new THREE.MeshLambertMaterial({ color, map: tex });

  for (const b of desc.boxes) {
    const q = b.q ?? [0, 0, 0, 1];
    const bd = (b.dynamic ? RAPIER.RigidBodyDesc.dynamic() : RAPIER.RigidBodyDesc.fixed())
      .setTranslation(b.p[0], b.p[1], b.p[2]).setRotation({ x: q[0], y: q[1], z: q[2], w: q[3] });
    if (b.dynamic) bd.setLinearDamping(0.3).setAngularDamping(0.6);
    const body = physics.createRigidBody(bd);
    const cd = RAPIER.ColliderDesc.cuboid(b.s[0] / 2, b.s[1] / 2, b.s[2] / 2).setFriction(0.9);
    if (b.dynamic) cd.setMass(b.mass);
    const collider = physics.createCollider(cd, body);
    let m = null;
    if (visual) {
      m = new THREE.Mesh(worldUV(new THREE.BoxGeometry(...b.s)), mat(b.color));
      m.position.fromArray(b.p);
      m.quaternion.fromArray(q);
      m.receiveShadow = true;
      m.castShadow = !b.floor;
      group.add(m);
      if (b.console) {
        // glowing holographic terminal screen above the console pedestal
        const screen = new THREE.Mesh(
          new THREE.PlaneGeometry(0.56, 0.36),
          new THREE.MeshBasicMaterial({ color: 0x5fd9ea, transparent: true, opacity: 0.55, side: THREE.DoubleSide }),
        );
        screen.position.set(b.p[0], b.p[1] + b.s[1] / 2 + 0.26, b.p[2]);
        screen.rotation.x = -0.22;
        group.add(screen);
      }
    }
    if (b.dynamic) dynamic.push({ body, collider, mesh: m, kind: 'box', size: b.s, width: Math.min(b.s[0], b.s[2]), halfH: b.s[1] / 2, mass: b.mass });
  }
  for (const s of desc.balls) {
    const body = physics.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(...s.p).setLinearDamping(0.25).setAngularDamping(0.5));
    const collider = physics.createCollider(RAPIER.ColliderDesc.ball(s.r).setMass(s.mass).setRestitution(0.45).setFriction(0.8), body);
    let m = null;
    if (visual) {
      m = new THREE.Mesh(new THREE.SphereGeometry(s.r, 28, 18), new THREE.MeshLambertMaterial({ color: s.color }));
      m.castShadow = m.receiveShadow = true;
      group.add(m);
    }
    dynamic.push({ body, collider, mesh: m, kind: 'ball', radius: s.r, width: s.r * 2, halfH: s.r, mass: s.mass });
  }
  for (const pf of desc.platforms ?? []) {
    const p0 = pf.at(0);
    const body = physics.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(p0.x, p0.y, p0.z));
    const collider = physics.createCollider(RAPIER.ColliderDesc.cuboid(pf.size[0] / 2, pf.size[1] / 2, pf.size[2] / 2).setFriction(1.0), body);
    let m = null;
    if (visual) {
      m = new THREE.Mesh(worldUV(new THREE.BoxGeometry(...pf.size)), mat(pf.color));
      m.position.set(p0.x, p0.y, p0.z);
      m.castShadow = m.receiveShadow = true;
      group.add(m);
    }
    platforms.push({ body, collider, mesh: m, at: pf.at, pos: { ...p0 }, delta: { x: 0, y: 0, z: 0 } });
  }

  // animated translucent water surface for the sunken tech pool
  let waterMat = null;
  if (visual && desc.pool) {
    const P = desc.pool;
    waterMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: { time: { value: 0 } },
      vertexShader: `
        varying vec2 vUv;
        varying vec3 vW;
        uniform float time;
        void main() {
          vUv = uv;
          vec3 p = position;
          float edge = smoothstep(0.0, 0.12, min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y)));
          p.z += (sin(p.x * 2.3 + time * 2.1) * 0.012 + cos(p.y * 2.9 - time * 1.7) * 0.010) * edge;
          vec4 wp = modelMatrix * vec4(p, 1.0);
          vW = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: `
        varying vec2 vUv;
        varying vec3 vW;
        uniform float time;
        void main() {
          vec2 p = vW.xz;
          float c1 = sin(p.x * 3.8 + time * 1.9) * cos(p.y * 3.4 - time * 1.5);
          float c2 = sin((p.x + p.y) * 5.2 - time * 2.4);
          float caustic = smoothstep(0.35, 0.92, c1 * 0.55 + c2 * 0.45);
          float border = 1.0 - smoothstep(0.0, 0.045, min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y)));
          vec3 deep = vec3(0.18, 0.66, 0.77);
          vec3 light = vec3(0.68, 0.95, 0.99);
          vec3 col = mix(deep, light, caustic * 0.38 + border * 0.65);
          gl_FragColor = vec4(col, 0.64 + border * 0.22);
        }
      `,
    });
    const wMesh = new THREE.Mesh(new THREE.PlaneGeometry(P.x1 - P.x0, P.z1 - P.z0, 28, 28), waterMat);
    wMesh.rotation.x = -Math.PI / 2;
    wMesh.position.set((P.x0 + P.x1) / 2, P.surface, (P.z0 + P.z1) / 2);
    wMesh.renderOrder = 3;
    group.add(wMesh);
  }
  const hg = hillGeometry(desc.hills);
  physics.createCollider(RAPIER.ColliderDesc.trimesh(hg.positions, hg.indices).setFriction(0.9), physics.createRigidBody(RAPIER.RigidBodyDesc.fixed()));
  if (visual) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(hg.positions, 3));
    geo.setIndex(new THREE.BufferAttribute(hg.indices, 1));
    geo.computeVertexNormals();
    const uv = new Float32Array((hg.positions.length / 3) * 2);
    for (let i = 0; i < uv.length / 2; i++) { uv[i * 2] = hg.positions[i * 3]; uv[i * 2 + 1] = hg.positions[i * 3 + 2]; }
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    const m = new THREE.Mesh(geo, mat(0xdfe9e6));
    m.receiveShadow = true;
    group.add(m);
  }
  physics.step(); // builds the query structures
  let simTime = 0;
  return {
    physics, group, desc, dynamic, platforms, spawn: desc.spawn,
    /** Water surface height at (x, z), or null outside the pool. */
    waterAt(x, z) {
      const P = desc.pool;
      if (!P || x < P.x0 || x > P.x1 || z < P.z0 || z > P.z1) return null;
      return P.surface;
    },
    /** Platform delta for a collider she is standing on, or null. */
    platformFor(collider) {
      if (!collider) return null;
      return platforms.find((p) => p.collider === collider || p.collider.handle === collider.handle) ?? null;
    },
    /** Advance kinematic moving platforms before physics.step(). */
    stepPlatforms(dt) {
      simTime += dt;
      for (const p of platforms) {
        const nxt = p.at(simTime);
        p.delta.x = nxt.x - p.pos.x;
        p.delta.y = nxt.y - p.pos.y;
        p.delta.z = nxt.z - p.pos.z;
        p.pos = nxt;
        p.body.setNextKinematicTranslation(nxt);
      }
      if (waterMat) waterMat.uniforms.time.value = simTime;
    },
    syncDynamic() {
      for (const d of dynamic) {
        if (!d.mesh) continue;
        const t = d.body.translation(), r = d.body.rotation();
        d.mesh.position.set(t.x, t.y, t.z);
        d.mesh.quaternion.set(r.x, r.y, r.z, r.w);
      }
      for (const p of platforms) {
        if (!p.mesh) continue;
        const t = p.body.translation();
        p.mesh.position.set(t.x, t.y, t.z);
      }
    },
  };
}

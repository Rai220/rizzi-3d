// Turns real motion capture (CMU Graphics Lab Motion Capture Database, BVH conversion by B. Hahne)
// into looping in-place gait clips for VRM humanoids.
//
//   node tools/retarget_cmu.mjs
//
// For each take: find the steadiest full gait cycle (left heel strike to left heel strike),
// retarget it, remove the travel (kept in the manifest as the natural speed), close the loop,
// smooth the 120 fps capture noise and write public/animations/<name>.vrma.
import fs from 'node:fs';
import path from 'node:path';
import { root } from './node_env.mjs';
import { updateManifest, writeVRMA } from './vrma.mjs';

const THREE = await import('three');
const { BVHLoader } = await import('three/addons/loaders/BVHLoader.js');

const U = 0.056444;        // CMU skeleton units -> metres
const SRC_FPS = 120, FPS = 60;
const OUT = path.join(root, 'public/animations');
const STANCE_WIDEN = 0.055; // rad

// name -> [take, { speed band used to pick the cycle }]
const TAKES = {
  walk: ['35_01', {}],
  walk_brisk: ['08_01', {}],
  jog: ['16_35', {}],
  run: ['09_01', {}],
};

const side = (fn) => Object.assign({}, fn('left', 'Left'), fn('right', 'Right'));
const MAP = {
  hips: 'Hips', spine: 'LowerBack', chest: 'Spine', upperChest: 'Spine1', neck: 'Neck1', head: 'Head',
  ...side((s, S) => ({
    [`${s}Shoulder`]: `${S}Shoulder`, [`${s}UpperArm`]: `${S}Arm`, [`${s}LowerArm`]: `${S}ForeArm`, [`${s}Hand`]: `${S}Hand`,
    [`${s}UpperLeg`]: `${S}UpLeg`, [`${s}LowerLeg`]: `${S}Leg`, [`${s}Foot`]: `${S}Foot`, [`${s}Toes`]: `${S}ToeBase`,
  })),
};
const PARENT = {
  hips: null, spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
  ...side((s) => ({
    [`${s}Shoulder`]: 'upperChest', [`${s}UpperArm`]: `${s}Shoulder`, [`${s}LowerArm`]: `${s}UpperArm`, [`${s}Hand`]: `${s}LowerArm`,
    [`${s}UpperLeg`]: 'hips', [`${s}LowerLeg`]: `${s}UpperLeg`, [`${s}Foot`]: `${s}LowerLeg`, [`${s}Toes`]: `${s}Foot`,
  })),
};
const BONES = Object.keys(MAP);
// limbs whose rest direction differs from the VRM T-pose (the CMU rest pose has splayed legs):
// bone -> [child that defines its direction, T-pose direction]
const TPOSE = {
  ...side((s, S) => ({
    [`${s}UpperLeg`]: [`${S}Leg`, [0, -1, 0]], [`${s}LowerLeg`]: [`${S}Foot`, [0, -1, 0]],
    [`${s}UpperArm`]: [`${S}ForeArm`, [s === 'left' ? 1 : -1, 0, 0]], [`${s}LowerArm`]: [`${S}Hand`, [s === 'left' ? 1 : -1, 0, 0]],
  })),
};

const clips = {};
for (const [name, [take]] of Object.entries(TAKES)) {
  const { skeleton, clip } = new BVHLoader().parse(fs.readFileSync(path.join(root, 'assets/anim-src/cmu', `${take}.bvh`), 'utf8'));
  const rootBone = skeleton.bones[0];
  const by = Object.fromEntries(skeleton.bones.map((b) => [b.name, b]));
  const src = Object.fromEntries(BONES.map((b) => [b, by[MAP[b]]]));

  // --- T-pose of the source skeleton: correction rotations and joint positions
  const Rt = {};
  for (const b of BONES) {
    Rt[b] = new THREE.Quaternion();
    if (TPOSE[b]) Rt[b].setFromUnitVectors(by[TPOSE[b][0]].position.clone().normalize(), new THREE.Vector3(...TPOSE[b][1]));
  }
  const rest = {};
  const restOf = (b) => {
    if (rest[b]) return rest[b];
    const p = PARENT[b];
    if (!p) return (rest[b] = new THREE.Vector3());
    // accumulate offsets from the mapped parent down to this bone, through unmapped joints
    const off = new THREE.Vector3();
    for (let n = src[b]; n !== src[p]; n = n.parent) off.add(n.position);
    return (rest[b] = restOf(p).clone().add(off.multiplyScalar(U).applyQuaternion(Rt[p])));
  };
  BONES.forEach(restOf);
  const legLen = rest.leftUpperLeg.distanceTo(rest.leftLowerLeg) + rest.leftLowerLeg.distanceTo(rest.leftFoot);
  const ankleH = legLen * 0.12;                               // same proportion as a VRoid body
  const hipsH = -rest.leftFoot.y + ankleH;
  for (const b of BONES) rest[b].y += hipsH;

  // --- sample the whole take in world space
  const mixer = new THREE.AnimationMixer(rootBone);
  mixer.clipAction(clip).play();
  const N = Math.floor(clip.duration * SRC_FPS);
  const frames = [];
  for (let i = 0; i < N; i++) {
    mixer.setTime(i / SRC_FPS);
    rootBone.updateMatrixWorld(true);
    const q = {};
    for (const b of BONES) q[b] = src[b].getWorldQuaternion(new THREE.Quaternion()).multiply(Rt[b].clone().invert());
    // the actor's pelvis is wider than a slim avatar's: with the same thigh angles her feet would
    // cross the midline, so both legs are swung outwards a little (feet keep their orientation)
    for (const [sd, sign] of [['left', 1], ['right', -1]]) {
      const out = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), sign * STANCE_WIDEN);
      q[`${sd}UpperLeg`].premultiply(out);
      q[`${sd}LowerLeg`].premultiply(out);
    }
    frames.push({
      q, hips: src.hips.getWorldPosition(new THREE.Vector3()).multiplyScalar(U),
      l: src.leftFoot.getWorldPosition(new THREE.Vector3()).multiplyScalar(U), r: src.rightFoot.getWorldPosition(new THREE.Vector3()).multiplyScalar(U),
    });
  }

  // --- heel strikes: a foot is furthest in front of the hips
  const strikesOf = (key) => {
    const lead = frames.map((f) => f[key].z - f.hips.z);
    const sm = lead.map((_, i) => { let s = 0, n = 0; for (let k = -4; k <= 4; k++) if (lead[i + k] !== undefined) { s += lead[i + k]; n++; } return s / n; });
    const out = [];
    for (let i = 2; i < N - 2; i++) if (sm[i] > sm[i - 1] && sm[i] >= sm[i + 1] && sm[i] > 0.05 && (!out.length || i - out[out.length - 1] > 30)) out.push(i);
    return out;
  };
  const strikes = { l: strikesOf('l'), r: strikesOf('r') };
  // pick the cycle (strike to next strike of the same foot) whose end pose is closest to its start pose
  const poseDiff = (a, b) => BONES.reduce((s, bn) => s + (1 - Math.abs(frames[a].q[bn].dot(frames[b].q[bn]))), 0) + Math.abs(frames[a].hips.y - frames[b].hips.y) * 4;
  let best = null;
  for (const key of ['l', 'r']) {
    for (let k = 0; k + 1 < strikes[key].length; k++) {
      const d = poseDiff(strikes[key][k], strikes[key][k + 1]);
      if (!best || d < best.d) best = { a: strikes[key][k], b: strikes[key][k + 1], d, key };
    }
  }
  if (!best) throw new Error(`${take}: no full gait cycle found (strikes ${JSON.stringify(strikes)})`);
  const { a, b } = best;
  const L = b - a;                                            // cycle length in source frames
  const T = L / SRC_FPS;
  const speed = (frames[b].hips.z - frames[a].hips.z) / T;
  const drift = (frames[b].hips.x - frames[a].hips.x) / T;

  // --- the cycle, in place, with the loop closed (the end-start mismatch is spread over the cycle)
  const cyc = [];
  for (let i = 0; i <= L; i++) {
    const f = frames[a + i], t = i / SRC_FPS, k = i / L;
    const q = {};
    for (const bn of BONES) {
      const fix = frames[a].q[bn].clone().multiply(frames[b].q[bn].clone().invert());   // takes the end pose back to the start pose
      q[bn] = new THREE.Quaternion().slerp(fix, k).multiply(f.q[bn]);
    }
    const p = new THREE.Vector3(f.hips.x - frames[a].hips.x - drift * t, f.hips.y - (frames[b].hips.y - frames[a].hips.y) * k, f.hips.z - frames[a].hips.z - speed * t);
    cyc.push({ q, p, ankle: Math.min(f.l.y, f.r.y) });
  }
  // centre the sway, put the supporting ankle at ankle height
  const mean = (g) => cyc.slice(0, L).reduce((s, c) => s + g(c), 0) / L;
  const mx = mean((c) => c.p.x), mz = mean((c) => c.p.z);
  const floor = [...cyc.map((c) => c.ankle)].sort((x, y) => x - y)[Math.floor(L * 0.1)] - ankleH;
  for (const c of cyc) { c.p.x -= mx; c.p.z -= mz; c.p.y -= floor; }

  // --- resample to FPS with a small periodic Gaussian filter (capture jitter)
  const n = Math.round(T * FPS);
  const times = [], rot = Object.fromEntries(BONES.map((bn) => [bn, []])), hipsPos = [];
  const W = [-3, -2, -1, 0, 1, 2, 3].map((d) => [d, Math.exp(-(d * d) / (2 * 1.6 * 1.6))]);
  const at = (x) => {                                         // smoothed sample at fractional source frame x (periodic)
    const p = new THREE.Vector3(), q = Object.fromEntries(BONES.map((bn) => [bn, new THREE.Quaternion(0, 0, 0, 0)]));
    let ws = 0;
    for (const [d, w] of W) {
      const y = (((x + d) % L) + L) % L, i = Math.floor(y), fr = y - i;
      const c0 = cyc[i], c1 = cyc[(i + 1) % L];
      p.addScaledVector(c0.p, w * (1 - fr)).addScaledVector(c1.p, w * fr);
      for (const bn of BONES) {
        const qq = c0.q[bn].clone().slerp(c1.q[bn], fr), acc = q[bn];
        const s = acc.lengthSq() > 0 && acc.dot(qq) < 0 ? -w : w;
        acc.set(acc.x + qq.x * s, acc.y + qq.y * s, acc.z + qq.z * s, acc.w + qq.w * s);
      }
      ws += w;
    }
    p.multiplyScalar(1 / ws);
    for (const bn of BONES) q[bn].normalize();
    return { p, q };
  };
  // the loop is periodic now, so it can start anywhere: begin at the left heel strike
  let shift = 0;
  for (let i = 0; i < L; i++) if (frames[a + i].l.z - frames[a + i].hips.z > frames[a + shift].l.z - frames[a + shift].hips.z) shift = i;
  for (let i = 0; i <= n; i++) {
    const s = at(((i % n) / n) * L + shift);
    times.push(+((i / n) * T).toFixed(5));
    for (const bn of BONES) {
      const local = PARENT[bn] ? s.q[PARENT[bn]].clone().invert().multiply(s.q[bn]) : s.q[bn].clone();
      const arr = rot[bn];
      if (arr.length && arr[arr.length - 4] * local.x + arr[arr.length - 3] * local.y + arr[arr.length - 2] * local.z + arr[arr.length - 1] * local.w < 0) local.set(-local.x, -local.y, -local.z, -local.w);
      arr.push(local.x, local.y, local.z, local.w);
    }
    hipsPos.push(s.p.x, s.p.y, s.p.z);
  }
  writeVRMA(path.join(OUT, `${name}.vrma`), name, {
    bones: BONES, parent: PARENT, rest, times, rot, hipsPos,
    generator: 'rizzi_3d tools/retarget_cmu.mjs (source: CMU Graphics Lab Motion Capture Database, mocap.cs.cmu.edu)',
  });
  clips[name] = { file: `${name}.vrma`, source: `CMU:${take}`, duration: +T.toFixed(4), loop: true, speed: +speed.toFixed(3), strikeL: 0, hipsHeight: +hipsH.toFixed(4), fingers: false };
  console.log(name.padEnd(11), `CMU ${take}`, `cycle ${a}-${b} of ${N} (${T.toFixed(2)} s)`, `speed ${speed.toFixed(2)} m/s`, `loop mismatch ${best.d.toFixed(3)}`, `hips ${hipsH.toFixed(3)} m`, `from ${best.key === 'l' ? 'left' : 'right'} strikes, L ${strikes.l.join(',')} R ${strikes.r.join(',')}`);
}
updateManifest(path.join(OUT, 'manifest.json'), 'cmu', clips);
console.log('wrote', Object.keys(clips).length, 'mocap clips');

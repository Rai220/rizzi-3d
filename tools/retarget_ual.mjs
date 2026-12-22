// Retargets clips of the CC0 "Universal Animation Library" (Quaternius) to VRM humanoid animations.
//
//   node tools/retarget_ual.mjs
//
// For every clip listed in CLIPS it writes public/animations/<name>.vrma (VRMC_vrm_animation 1.0,
// one clip per file, usable with any VRM model in three-vrm / UniVRM / Blender VRM add-on / Godot)
// and collects gameplay metadata into public/animations/manifest.json:
//   duration, loop, natural ground speed of locomotion loops, foot-strike phase, and the
//   root-motion curve of *_RM clips (the .vrma itself is always in place).
//
// Method: both rigs share the same T-pose, so for each bone the world-space rotation delta from
// the T-pose (D = R_anim * R_rest^-1) is copied; a VRMA skeleton with identity rest rotations
// then needs local rotations D_parent^-1 * D.
import fs from 'node:fs';
import path from 'node:path';
import { fsUrl, root } from './node_env.mjs';
import { updateManifest } from './vrma.mjs';

const THREE = await import('three');
const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');

const FPS = 30;
const OUT = path.join(root, 'public/animations');

// name -> [library, source clip, options]
const CLIPS = {
  sprint: ['UAL1', 'Sprint_Loop', { loop: true, gait: true }],
  crouch_idle: ['UAL1', 'Crouch_Idle_Loop', { loop: true }],
  crouch_walk: ['UAL1', 'Crouch_Fwd_Loop', { loop: true, gait: true }],
  roll: ['UAL1', 'Roll_RM', { rootMotion: true }],
  dance: ['UAL1', 'Dance_Loop', { loop: true }],
  slide_loop: ['UAL2', 'Slide_Loop', { loop: true }],
  swim_idle: ['UAL1', 'Swim_Idle_Loop', { loop: true }],
  swim_fwd: ['UAL1', 'Swim_Fwd_Loop', { loop: true }],
};

const side = (fn) => Object.assign({}, fn('left', 'L', '_l'), fn('right', 'R', '_r'));
const FINGER = { Index: ['f_index', 'index'], Middle: ['f_middle', 'middle'], Ring: ['f_ring', 'ring'], Little: ['f_pinky', 'pinky'] };
// VRM bone -> [UAL1 (Rigify DEF) name, UAL2 (UE mannequin) name]
const MAP = {
  hips: ['DEF-hips', 'pelvis'], spine: ['DEF-spine001', 'spine_01'], chest: ['DEF-spine002', 'spine_02'], upperChest: ['DEF-spine003', 'spine_03'],
  neck: ['DEF-neck', 'neck_01'], head: ['DEF-head', 'Head'],
  ...side((s, a, b) => {
    const m = {
      [`${s}Shoulder`]: [`DEF-shoulder${a}`, `clavicle${b}`], [`${s}UpperArm`]: [`DEF-upper_arm${a}`, `upperarm${b}`],
      [`${s}LowerArm`]: [`DEF-forearm${a}`, `lowerarm${b}`], [`${s}Hand`]: [`DEF-hand${a}`, `hand${b}`],
      [`${s}UpperLeg`]: [`DEF-thigh${a}`, `thigh${b}`], [`${s}LowerLeg`]: [`DEF-shin${a}`, `calf${b}`],
      [`${s}Foot`]: [`DEF-foot${a}`, `foot${b}`], [`${s}Toes`]: [`DEF-toe${a}`, `ball${b}`],
      [`${s}ThumbMetacarpal`]: [`DEF-thumb01${a}`, `thumb_01${b}`], [`${s}ThumbProximal`]: [`DEF-thumb02${a}`, `thumb_02${b}`], [`${s}ThumbDistal`]: [`DEF-thumb03${a}`, `thumb_03${b}`],
    };
    for (const [f, [n1, n2]] of Object.entries(FINGER)) {
      ['Proximal', 'Intermediate', 'Distal'].forEach((seg, i) => { m[`${s}${f}${seg}`] = [`DEF-${n1}0${i + 1}${a}`, `${n2}_0${i + 1}${b}`]; });
    }
    return m;
  }),
};
const PARENT = {
  hips: null, spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
  ...side((s) => {
    const m = {
      [`${s}Shoulder`]: 'upperChest', [`${s}UpperArm`]: `${s}Shoulder`, [`${s}LowerArm`]: `${s}UpperArm`, [`${s}Hand`]: `${s}LowerArm`,
      [`${s}UpperLeg`]: 'hips', [`${s}LowerLeg`]: `${s}UpperLeg`, [`${s}Foot`]: `${s}LowerLeg`, [`${s}Toes`]: `${s}Foot`,
      [`${s}ThumbMetacarpal`]: `${s}Hand`, [`${s}ThumbProximal`]: `${s}ThumbMetacarpal`, [`${s}ThumbDistal`]: `${s}ThumbProximal`,
    };
    for (const f of Object.keys(FINGER)) {
      m[`${s}${f}Proximal`] = `${s}Hand`; m[`${s}${f}Intermediate`] = `${s}${f}Proximal`; m[`${s}${f}Distal`] = `${s}${f}Intermediate`;
    }
    return m;
  }),
};
const BONES = Object.keys(MAP);

// ------------------------------------------------------------------ VRMA writer
function writeVRMA(file, name, rest, times, rot, hipsPos) {
  const nodes = [{ name: 'root', children: [1] }];
  const index = Object.fromEntries(BONES.map((b, i) => [b, i + 1]));
  for (const b of BONES) {
    const p = PARENT[b];
    const t = rest[b].clone().sub(p ? rest[p] : new THREE.Vector3());
    nodes.push({ name: b, translation: t.toArray().map((x) => +x.toFixed(6)) });
    if (p) (nodes[index[p]].children ??= []).push(index[b]);
  }
  const chunks = [];
  const views = [];
  const accessors = [];
  let off = 0;
  const push = (arr, type, minmax) => {
    const buf = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
    views.push({ buffer: 0, byteOffset: off, byteLength: buf.length });
    chunks.push(buf);
    off += buf.length;
    const n = { SCALAR: 1, VEC3: 3, VEC4: 4 }[type];
    const a = { bufferView: views.length - 1, componentType: 5126, count: arr.length / n, type };
    if (minmax) { a.min = [Math.min(...arr)]; a.max = [Math.max(...arr)]; }
    accessors.push(a);
    return accessors.length - 1;
  };
  const tAcc = push(new Float32Array(times), 'SCALAR', true);
  const samplers = [];
  const channels = [];
  samplers.push({ input: tAcc, output: push(new Float32Array(hipsPos), 'VEC3'), interpolation: 'LINEAR' });
  channels.push({ sampler: 0, target: { node: index.hips, path: 'translation' } });
  for (const b of BONES) {
    samplers.push({ input: tAcc, output: push(new Float32Array(rot[b]), 'VEC4'), interpolation: 'LINEAR' });
    channels.push({ sampler: samplers.length - 1, target: { node: index[b], path: 'rotation' } });
  }
  const json = {
    asset: { version: '2.0', generator: 'rizzi_3d tools/retarget_ual.mjs (source: Universal Animation Library by Quaternius, CC0)' },
    extensionsUsed: ['VRMC_vrm_animation'],
    extensions: { VRMC_vrm_animation: { specVersion: '1.0', humanoid: { humanBones: Object.fromEntries(BONES.map((b) => [b, { node: index[b] }])) } } },
    scene: 0, scenes: [{ nodes: [0] }], nodes,
    animations: [{ name, channels, samplers }],
    accessors, bufferViews: views, buffers: [{ byteLength: off }],
  };
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc((4 - (js.length % 4)) % 4, 0x20)]);
  const bin = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  const h1 = Buffer.alloc(8); h1.writeUInt32LE(js.length, 0); h1.write('JSON', 4);
  const h2 = Buffer.alloc(8); h2.writeUInt32LE(bin.length, 0); h2.write('BIN\0', 4);
  fs.writeFileSync(file, Buffer.concat([head, h1, js, h2, bin]));
}

// ------------------------------------------------------------------ main
const libs = {};
for (const [key, file] of [['UAL1', 'UAL1_Standard.glb'], ['UAL2', 'UAL2_Standard.glb']]) {
  const gltf = await new GLTFLoader().loadAsync(fsUrl(path.join(root, 'assets/anim-src', file)));
  gltf.scene.updateMatrixWorld(true);
  const by = {};
  gltf.scene.traverse((o) => { by[o.name] = o; });
  const col = key === 'UAL1' ? 0 : 1;
  const bones = Object.fromEntries(BONES.map((b) => [b, by[MAP[b][col]]]));
  for (const [b, o] of Object.entries(bones)) if (!o) throw new Error(`${key}: bone ${MAP[b][col]} (${b}) not found`);
  const restQ = Object.fromEntries(BONES.map((b) => [b, bones[b].getWorldQuaternion(new THREE.Quaternion())]));
  const restP = Object.fromEntries(BONES.map((b) => [b, bones[b].getWorldPosition(new THREE.Vector3())]));
  const rootNode = by.root;
  libs[key] = { gltf, bones, restQ, restP, rootNode, rootRestQ: rootNode.getWorldQuaternion(new THREE.Quaternion()), mixer: new THREE.AnimationMixer(gltf.scene) };
}

fs.mkdirSync(OUT, { recursive: true });
const manifest = { fps: FPS, hipsHeight: +libs.UAL1.restP.hips.y.toFixed(4), source: 'Universal Animation Library 1 & 2 by Quaternius (CC0)', clips: {} };
const q = new THREE.Quaternion();
const v = new THREE.Vector3();
for (const [name, [libKey, clipName, opt]] of Object.entries(CLIPS)) {
  const L = libs[libKey];
  const clip = L.gltf.animations.find((a) => a.name === clipName);
  if (!clip) throw new Error(`clip ${clipName} not found in ${libKey}`);
  L.mixer.stopAllAction();
  const action = L.mixer.clipAction(clip);
  action.setLoop(THREE.LoopOnce); action.clampWhenFinished = true;
  action.reset().play();
  const n = Math.max(2, Math.round(clip.duration * FPS) + 1);
  const times = [];
  const rot = Object.fromEntries(BONES.map((b) => [b, []]));
  const hipsPos = [];
  const rootMotion = [];
  const feet = { left: [], right: [] };
  const D = {};
  for (let i = 0; i < n; i++) {
    const t = Math.min(clip.duration, i / FPS);
    times.push(+(i / FPS).toFixed(5));
    L.mixer.setTime(Math.min(t, clip.duration - 1e-4));
    L.gltf.scene.updateMatrixWorld(true);
    const rq = L.rootNode.getWorldQuaternion(new THREE.Quaternion()).multiply(L.rootRestQ.clone().invert()); // root delta (yaw)
    const rp = L.rootNode.getWorldPosition(new THREE.Vector3());
    const rqi = rq.clone().invert();
    for (const b of BONES) D[b] = rqi.clone().multiply(L.bones[b].getWorldQuaternion(q)).multiply(L.restQ[b].clone().invert());
    for (const b of BONES) {
      const local = PARENT[b] ? D[PARENT[b]].clone().invert().multiply(D[b]) : D[b].clone();
      const arr = rot[b];
      // keep neighbouring keys in the same quaternion hemisphere (LINEAR interpolation)
      if (arr.length && arr[arr.length - 4] * local.x + arr[arr.length - 3] * local.y + arr[arr.length - 2] * local.z + arr[arr.length - 1] * local.w < 0) local.set(-local.x, -local.y, -local.z, -local.w);
      arr.push(local.x, local.y, local.z, local.w);
    }
    const hp = L.bones.hips.getWorldPosition(v).sub(rp).applyQuaternion(rqi);
    hipsPos.push(hp.x, hp.y, hp.z);
    rootMotion.push([rp.x, rp.y, rp.z].map((x) => +x.toFixed(4)));
    for (const s of ['left', 'right']) {
      const f = L.bones[`${s}Foot`].getWorldPosition(new THREE.Vector3()).sub(rp).applyQuaternion(rqi);
      const toe = L.bones[`${s}Toes`].getWorldPosition(new THREE.Vector3()).sub(rp).applyQuaternion(rqi);
      feet[s].push({ y: f.y, z: f.z, toeY: toe.y });
    }
  }
  writeVRMA(path.join(OUT, `${name}.vrma`), name, L.restP, times, rot, hipsPos);

  const info = { file: `${name}.vrma`, source: `${libKey}:${clipName}`, duration: +((n - 1) / FPS).toFixed(4), loop: !!opt.loop, hipsHeight: manifest.hipsHeight };
  if (opt.gait) {
    // natural ground speed: how fast the planted foot travels backwards under the body
    let dist = 0, time = 0;
    for (const s of ['left', 'right']) {
      for (let i = 1; i < n; i++) {
        const a = feet[s][i - 1], b = feet[s][i];
        const other = feet[s === 'left' ? 'right' : 'left'][i];
        const planted = Math.min(b.y, b.toeY + 0.09) < Math.min(other.y, other.toeY + 0.09) && b.z < a.z; // supporting foot, moving back
        if (planted) { dist += a.z - b.z; time += 1 / FPS; }
      }
    }
    info.speed = +(dist / Math.max(time, 1e-6)).toFixed(3);
    // phase of the left foot strike: left foot furthest forward
    let best = 0;
    for (let i = 0; i < n - 1; i++) if (feet.left[i].z > feet.left[best].z) best = i;
    info.strikeL = +(best / (n - 1)).toFixed(4);
  }
  if (opt.rootMotion) info.rootMotion = rootMotion;
  info.hipsY = [Math.min(...hipsPos.filter((_, i) => i % 3 === 1)), Math.max(...hipsPos.filter((_, i) => i % 3 === 1))].map((x) => +x.toFixed(3));
  manifest.clips[name] = info;
  console.log(name.padEnd(12), info.source.padEnd(24), `${info.duration}s`, opt.gait ? `speed ${info.speed} m/s strikeL ${info.strikeL}` : '',
    opt.rootMotion ? `root end [${rootMotion[n - 1]}]` : '', `hipsY ${info.hipsY}`);
}
const manifestFile = path.join(OUT, 'manifest.json');
// Idle is already a VRMA file in ChatVRM. Use its exact duration at load time.
updateManifest(manifestFile, 'chatvrm', {
  idle: { file: 'idle_loop.vrma', source: 'pixiv/ChatVRM', loop: true, fingers: false },
});
updateManifest(manifestFile, 'ual', manifest.clips, { fps: FPS, hipsHeight: manifest.hipsHeight });
console.log('wrote', Object.keys(manifest.clips).length, 'clips to', OUT);

// Minimal writer for VRM Animation files (VRMC_vrm_animation 1.0, one clip, GLB container).
import fs from 'node:fs';

/**
 * @param bones   humanoid bone names, parents before children
 * @param parent  bone -> parent bone (null for hips)
 * @param rest    bone -> {x,y,z} T-pose world position (metres); bones get identity rest rotations
 * @param times   key times (s)
 * @param rot     bone -> flat [x,y,z,w,...] local rotations
 * @param hipsPos flat [x,y,z,...] hips translation relative to the root
 */
export function writeVRMA(file, name, { bones, parent, rest, times, rot, hipsPos, generator }) {
  const nodes = [{ name: 'root', children: [1] }];
  const index = Object.fromEntries(bones.map((b, i) => [b, i + 1]));
  for (const b of bones) {
    const p = parent[b];
    const t = p ? [rest[b].x - rest[p].x, rest[b].y - rest[p].y, rest[b].z - rest[p].z] : [rest[b].x, rest[b].y, rest[b].z];
    nodes.push({ name: b, translation: t.map((x) => +x.toFixed(6)) });
    if (p) (nodes[index[p]].children ??= []).push(index[b]);
  }
  const chunks = [], views = [], accessors = [];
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
  const samplers = [{ input: tAcc, output: push(new Float32Array(hipsPos), 'VEC3'), interpolation: 'LINEAR' }];
  const channels = [{ sampler: 0, target: { node: index.hips, path: 'translation' } }];
  for (const b of bones) {
    samplers.push({ input: tAcc, output: push(new Float32Array(rot[b]), 'VEC4'), interpolation: 'LINEAR' });
    channels.push({ sampler: samplers.length - 1, target: { node: index[b], path: 'rotation' } });
  }
  const json = {
    asset: { version: '2.0', generator },
    extensionsUsed: ['VRMC_vrm_animation'],
    extensions: { VRMC_vrm_animation: { specVersion: '1.0', humanoid: { humanBones: Object.fromEntries(bones.map((b) => [b, { node: index[b] }])) } } },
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

/** Merge clip entries into public/animations/manifest.json, keeping what other tools wrote. */
export function updateManifest(file, owner, clips, extra = {}) {
  const m = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : { fps: 30, clips: {} };
  for (const [k, v] of Object.entries(m.clips)) if (v.tool === owner) delete m.clips[k];
  for (const [k, v] of Object.entries(clips)) m.clips[k] = { ...v, tool: owner };
  Object.assign(m, extra);
  fs.writeFileSync(file, JSON.stringify(m));
  return m;
}

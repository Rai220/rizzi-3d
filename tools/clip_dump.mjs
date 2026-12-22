// Samples retargeted clips on Rizzi and dumps posed skeletons for tools/blender_preview.py.
//   node tools/clip_dump.mjs out.json walk:0,0.25,0.5,0.75 roll:0,0.2,0.4 ...   (times are fractions of the clip)
import fs from 'node:fs';
import { LOCAL } from './node_env.mjs';

const THREE = await import('three');
const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
const { VRMAnimationLoaderPlugin, createVRMAnimationClip } = await import('@pixiv/three-vrm-animation');
const { Avatar } = await import('../src/avatar.js');

const avatar = new Avatar();
await avatar.load(LOCAL + 'models/rizzi.vrm');
const vrm = avatar.vrm;
const scene = new THREE.Scene();
scene.add(avatar.root);
const manifest = JSON.parse(fs.readFileSync(new URL('../public/animations/manifest.json', import.meta.url)));
const bones = [];
vrm.scene.traverse((o) => { if (o.isBone) bones.push(o); });
const snap = (offset) => {
  scene.updateMatrixWorld(true);
  const inv = vrm.scene.matrixWorld.clone().invert();
  const out = {};
  for (const b of bones) {
    const m = inv.clone().multiply(b.matrixWorld);
    if (offset) m.premultiply(new THREE.Matrix4().makeTranslation(-offset[0], offset[1], -offset[2])); // model space of a VRM0 file faces -Z
    out[b.name] = m.transpose().toArray().map((x) => +x.toFixed(5));
  }
  return { bones: out, morphs: [] };
};
const res = { rest: snap() };
const loader = new GLTFLoader();
loader.register((p) => new VRMAnimationLoaderPlugin(p));
const mixer = new THREE.AnimationMixer(vrm.scene);
const keys = [];
for (const arg of process.argv.slice(3)) {
  const [name, ts] = arg.split(':');
  const info = manifest.clips[name];
  const g = await loader.loadAsync(LOCAL + 'animations/' + info.file);
  const clip = createVRMAnimationClip(g.userData.vrmAnimations[0], vrm);
  mixer.stopAllAction();
  const act = mixer.clipAction(clip);
  act.play();
  const scale = vrm.humanoid.normalizedRestPose.hips.position[1] / (info.hipsHeight ?? manifest.hipsHeight);
  for (const f of ts.split(',').map(Number)) {
    vrm.humanoid.resetNormalizedPose();
    const duration = info.duration ?? clip.duration;
    mixer.setTime(Math.min(f * duration, duration - 1e-3));
    vrm.humanoid.update();
    let off = null;
    if (info.rootMotion && process.env.ROOT_MOTION !== '0') {
      const x = f * (info.rootMotion.length - 1), i = Math.min(Math.floor(x), info.rootMotion.length - 2), k = x - i;
      off = [0, 1, 2].map((c) => (info.rootMotion[i][c] * (1 - k) + info.rootMotion[i + 1][c] * k) * scale);
    }
    const key = `${name}@${f}`;
    res[key] = snap(off);
    keys.push(key);
  }
}
fs.writeFileSync(process.argv[2], JSON.stringify(res));
console.log(keys.join(','));

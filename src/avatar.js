// VRM body, procedural gaze, facial expressions and spring-bone dynamics.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { VRMLookAtQuaternionProxy } from '@pixiv/three-vrm-animation';
import { noise, smooth } from './rig.js';

const FACE_KEYS = ['Smile', 'Grin', 'Warm', 'Focus'];
const _UP = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _qId = new THREE.Quaternion();
const _qTmp = new THREE.Quaternion();
const _qPose = new THREE.Quaternion();
const _eTmp = new THREE.Euler();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _gRight = new THREE.Vector3();
const _gUp = new THREE.Vector3();
const torsoQ = (pitch = 0, yaw = 0, roll = 0) => _qPose.setFromEuler(_eTmp.set(pitch, yaw, -roll, 'YXZ'));
const rand = (a, b) => a + Math.random() * (b - a);

/** The idle capture drifts off-centre: keep the vertical motion, re-centre the hips horizontally. */
export function recenterClip(clip) {
  for (const tr of clip.tracks) {
    if (!tr.name.endsWith('.position')) continue;
    const n = tr.values.length / 3;
    let mx = 0, mz = 0;
    for (let i = 0; i < n; i++) { mx += tr.values[i * 3]; mz += tr.values[i * 3 + 2]; }
    for (let i = 0; i < n; i++) { tr.values[i * 3] -= mx / n; tr.values[i * 3 + 2] -= mz / n; }
  }
  return clip;
}

const BUST = { stiffness: 5.5, drag: 0.7 };      // spring bones of the bust (three-vrm units)

export class Avatar {
  constructor() {
    this.root = new THREE.Group();           // faces +Z
    this.lookTarget = new THREE.Object3D();  // world-space point she looks at
    this.focus = new THREE.Vector3(0, 1.4, 3); // point of attention in the world
    this.time = 0;
    this.expression = 'Smile';
    this.face = {};
    this.head = { yaw: 0, pitch: 0 };
    this.blink = { next: 1.5, t: -1, double: false, lastAt: -1 };
    this.glance = { next: 5, until: 0, off: new THREE.Vector3() };
    this.saccade = { next: 0, off: new THREE.Vector3() };
  }

  async load(modelUrl, onProgress) {
    const loader = new GLTFLoader();
    loader.register((p) => new VRMLoaderPlugin(p));
    const gltf = await loader.loadAsync(modelUrl, (e) => onProgress?.(e.total ? e.loaded / e.total : 0));
    const vrm = gltf.userData.vrm;
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.combineSkeletons(gltf.scene);
    VRMUtils.rotateVRM0(vrm);
    vrm.scene.traverse((o) => { o.frustumCulled = false; });
    this.vrm = vrm;
    this.v0 = vrm.meta?.metaVersion === '0';
    this.root.add(vrm.scene);
    vrm.lookAt.target = this.lookTarget;
    if (vrm.lookAt && !vrm.scene.children.some((o) => o instanceof VRMLookAtQuaternionProxy)) {
      const lookProxy = new VRMLookAtQuaternionProxy(vrm.lookAt);
      lookProxy.name = 'VRMLookAtQuaternionProxy';
      vrm.scene.add(lookProxy);
    }
    // Dampen secondary motion under the fitted jacket.
    for (const j of vrm.springBoneManager?.joints ?? []) {
      if (/Bust/i.test(j.bone.name)) { j.settings.stiffness = BUST.stiffness; j.settings.dragForce = BUST.drag; }
    }
    this.bones = {};
    this.mixer = new THREE.AnimationMixer(vrm.scene);
    // AnimationMixer only writes a property when its value changed, so the layers added on top
    // each frame would pile up on bones whose track is momentarily constant. Keep the clean
    // mixer output here and restore it before every mixer update.
    this.mixed = [];
    for (const name of Object.keys(vrm.humanoid.humanBones)) {
      const node = this.bone(name);
      if (node) this.mixed.push({ node, q: node.quaternion.clone(), p: node.position.clone() });
    }
    return this;
  }

  bone(name) {
    return (this.bones[name] ??= this.vrm.humanoid.getNormalizedBoneNode(name));
  }

  /** VRM1-convention quaternion -> this model's normalized bone space. */
  conv(q) {
    return this.v0 ? _q.set(-q.x, q.y, -q.z, q.w) : _q.copy(q);
  }

  blendBone(name, q, w) {
    const b = this.bone(name);
    if (b && w > 0) b.quaternion.slerp(this.conv(q), w);
  }

  addBone(name, q, w = 1) {
    const b = this.bone(name);
    if (!b) return;
    this.conv(q);
    if (w < 1) _q.slerp(_qId, 1 - w);
    b.quaternion.multiply(_q);
  }

  update(dt) {
    dt = Math.min(dt, 0.05);
    this.time += dt;
    this.driver(dt);
    this.updateLook(dt);
    this.updateFace(dt);
    this.vrm.update(dt);
  }

  updateLook(dt) {
    const t = this.time;
    const headNode = this.vrm.humanoid.getRawBoneNode('head');
    headNode.getWorldPosition(_v);
    const goal = _v2;
    this.root.getWorldQuaternion(_qTmp);
    goal.copy(this.focus);
    // gaze-perpendicular basis so sideways glances and saccades work at any heading / camera orbit
    _v3.subVectors(goal, _v);
    const dist = Math.max(0.6, _v3.length());
    _gRight.crossVectors(_UP, _v3);
    if (_gRight.lengthSq() < 1e-6) _gRight.set(1, 0, 0).applyQuaternion(_qTmp);
    else _gRight.normalize();
    _gUp.crossVectors(_v3, _gRight);
    if (_gUp.lengthSq() < 1e-6) _gUp.copy(_UP);
    else _gUp.normalize();
    // occasional glance away, like a person whose attention drifts for a moment
    if (t > this.glance.next) {
      this.glance.until = t + rand(0.5, 1.3);
      this.glance.next = t + rand(4.5, 10);
      this.glance.off.set(rand(-0.9, 0.9), rand(-0.15, 0.35), 0);
    }
    if (t < this.glance.until) {
      goal.addScaledVector(_gRight, this.glance.off.x * dist * 0.5).addScaledVector(_gUp, this.glance.off.y * dist * 0.5);
    }
    // micro-saccades of the eyes
    if (t > this.saccade.next) {
      this.saccade.next = t + rand(0.25, 1.6);
      this.saccade.off.set(rand(-1, 1), rand(-0.6, 0.6), 0).multiplyScalar(0.028 * dist);
    }
    // head follows the eyes, slower and only part of the way; when target goes behind her, relax forward (no owl neck)
    const local = this.root.worldToLocal(_v3.copy(goal)).sub(this.root.worldToLocal(_v4.copy(_v)));
    const frontFactor = smooth((local.z + 0.35) / 0.65);
    const rawYaw = Math.atan2(local.x, Math.max(0.15, local.z)) * frontFactor;
    const rawPitch = Math.atan2(local.y, Math.max(0.2, Math.hypot(local.x, local.z))) * frontFactor;
    const yaw = THREE.MathUtils.clamp(rawYaw, -1.05, 1.05) * 0.55;
    const pitch = THREE.MathUtils.clamp(rawPitch, -0.52, 0.62) * 0.5;
    // gaze-shift blink: humans reflexively blink on large attention shifts, preventing a glassy robotic stare
    if (Math.hypot(yaw - this.head.yaw, pitch - this.head.pitch) > 0.22 && this.blink.t < 0 && t - this.blink.lastAt > 0.48) {
      this.blink.t = 0;
    }
    const k = 1 - Math.exp(-dt * 4.5);
    this.head.yaw += (yaw - this.head.yaw) * k;
    this.head.pitch += (pitch - this.head.pitch) * k;
    const nz = noise(t * 0.35, 11) * 0.02;
    this.addBone('neck', torsoQ(-this.head.pitch * 0.35, this.head.yaw * 0.4, nz));
    this.addBone('head', torsoQ(-this.head.pitch * 0.65, this.head.yaw * 0.6, this.head.yaw * -0.08 + nz));
    this.addBone('upperChest', torsoQ(0, this.head.yaw * 0.12, 0));

    // clamp eye target within a comfortable human ocular cone around her head heading so pupils never roll into sclera corners
    const headFwdYaw = this.head.yaw;
    const headFwdPitch = this.head.pitch;
    const eyeYaw = THREE.MathUtils.clamp(rawYaw - headFwdYaw, -0.34, 0.34) + headFwdYaw;
    const eyePitch = THREE.MathUtils.clamp(rawPitch - headFwdPitch, -0.24, 0.26) + headFwdPitch;
    const dEye = Math.max(0.8, dist);
    _v4.set(
      Math.sin(eyeYaw) * Math.cos(eyePitch) * dEye,
      Math.sin(eyePitch) * dEye,
      Math.cos(eyeYaw) * Math.cos(eyePitch) * dEye,
    );
    const eyeGoal = this.root.localToWorld(_v4.add(this.root.worldToLocal(_v3.copy(_v))))
      .addScaledVector(_gRight, this.saccade.off.x)
      .addScaledVector(_gUp, this.saccade.off.y);
    if (!this._eyeInit) { this.lookTarget.position.copy(eyeGoal); this._eyeInit = true; }
    this.lookTarget.position.lerp(eyeGoal, 1 - Math.exp(-dt * 18));
    this.lookTarget.updateMatrixWorld();
  }

  updateFace(dt) {
    const em = this.vrm.expressionManager;
    if (!em) return;
    const t = this.time;
    const k = 1 - Math.exp(-dt * 11);
    for (const name of FACE_KEYS) {
      const cur = this.face[name] ?? 0;
      const target = name === this.expression ? 1 : 0;
      this.face[name] = cur + (target - cur) * k;
      em.setValue(name, this.face[name]);
    }
    // The seated expression already closes the eyes.
    const eyesBusy = this.face.Warm > 0.42;
    const b = this.blink;
    let blink = 0;
    if (b.t < 0 && t > b.next && !eyesBusy) b.t = 0;
    if (b.t >= 0) {
      b.t += dt;
      const close = 0.065, open = 0.115;
      blink = b.t < close ? b.t / close : Math.max(0, 1 - (b.t - close) / open);
      if (b.t > close + open) {
        b.t = -1;
        b.lastAt = t;
        b.next = t + (!b.double && Math.random() < 0.18 ? 0.12 : rand(2.0, 5.6));
        b.double = b.next - t < 0.2;
      }
    }
    em.setValue('blink', eyesBusy ? 0 : blink);
  }
}

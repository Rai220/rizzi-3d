// Rizzi as a playable character.
//
//  body      a capsule that floats above the ground on a spring-damper suspension (ride height
//            0.36 m): steps and kerbs pass under it without stopping it, the ride spring lifts
//            the body over them. Rapier's character controller resolves the capsule against
//            walls, ledges and dynamic bodies (which it pushes); gravity acts when the probe
//            under her finds no ground.
//  gaits     motion-captured walk / brisk walk / jog / run cycles (CMU mocap) plus a keyed sprint,
//            blended by ground speed with synchronised foot phases. walking.js plans
//            footprints and high steps, running.js handles stance and flight on level ground.
//  dynamics  everything that carries weight is a spring-damper instead of a snap:
//              - velocity follows the stick through a critically damped spring; she runs where
//                she faces, and her heading turns as fast as legs can step it round, her grip
//                allows and the hip of the supporting leg rotates (see `step`), banking a little;
//                on the spot she turns round with steps, the head and shoulders leading;
//              - the actors' forward lean is taken out of the running gaits (she runs upright);
//              - arms, hands, chest and head follow the animation through under-damped
//                rotational springs (follow-through instead of rigid playback);
//              - uphill she slows down and leans into the slope, downhill she leans back.
//  legs      see legs.js: joint ranges, the sole as a rigid plate on the real surface, footholds
//            chosen ahead of the swinging foot, the pelvis carried by the feet. A ledge of up to
//            0.62 m is stepped onto with a script that only sets the pace: leading foot up, weight
//            over it, body rises as the leg straightens, other foot follows.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMAnimationLoaderPlugin, createVRMAnimationClip } from '@pixiv/three-vrm-animation';
import { recenterClip } from '../avatar.js';
import { setWorldQuaternion, twoBoneIK } from './ik.js';
import { Legs, clamp, damp, smoothstep, spring } from './legs.js';
import { Walking } from './walking.js';
import { runningStride } from './running.js';
import { Moves } from './moves.js';
import { arm, fingers, foot as footQ, lowerLeg, torso, upperLeg } from '../rig.js';

export const TUNING = {
  radius: 0.22, height: 1.5, crouchHeight: 1.02, float: 0.36, skin: 0.02, rideHalflife: 0.06,
  crouch: 0.72, walk: 1.15, jog: 2.9, sprint: 4.6,
  stairJog: 1.19, stairSprint: 1.29, stairHold: 0.67, // m/s on regular treads, seconds to clear the last one
  velHalflife: 0.11, airHalflife: 0.4, turnHalflife: 0.07,
  latAccel: 5.5,           // m/s^2 of sideways grip: the faster she runs, the wider she has to turn
  turnStand: 3.3,          // rad/s she can step herself round on the spot (190 deg/s) ...
  turnStride: 2.1,         // ... and while she walks: the supporting hip lets the pelvis turn only so far per step
  turnAccel: 16,           // rad/s^2: a body does not start or stop turning at once
  turnTime: 0.22,          // s: how the turn eases out as she comes to face where she is going
  turnPivot: 0.4,          // rad/s she may still turn when a supporting hip is at the end of its rotation (the foot pivots)
  bank: 0.42,              // share of the physical lean angle atan(a / g) she shows in a turn
  bankMax: 12,             // degrees
  trunkLean: [1.5, 1.6],   // upright running: forward lean of the trunk allowed, degrees = a + b * speed
  jumpPrep: 0.3,           // s of sinking and pushing off before she leaves the ground (shorter at a run)
  // (real gravity and a jump a person can make: 0.45 m. It used to be 2.2 g and a jump of a metre)
  gravity: 9.81, jumpSpeed: 2.95, coyote: 0.12,
  snap: 0.4, maxSlope: 46,
  uphillSlow: 0.9, downhillSlow: 0.3,
  rollDistance: 3.5, rollRate: 1.15, slideDuration: 0.86, climbMin: 0.42, climbMax: 1.85,       // (the highest edge she can get her hands on with a hop)
  stepMax: 0.62,           // ledges up to this height are simply stepped onto, no key needed
  autoClimb: 0.3,          // seconds of pushing against a higher ledge before she climbs it by herself
};
const GAITS = ['walk', 'walk_brisk', 'jog', 'run', 'sprint'];
const STEP_EXIT = 0.32;
const CLIPS = ['idle', ...GAITS, 'roll', 'crouch_idle', 'crouch_walk', 'slide_loop', 'dance', 'swim_idle', 'swim_fwd'];
const UP = new THREE.Vector3(0, 1, 0);
const v1 = new THREE.Vector3(), v2 = new THREE.Vector3(), v3 = new THREE.Vector3();
const q1 = new THREE.Quaternion(), q2 = new THREE.Quaternion();
const angleDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

/** Under-damped rotational spring: a bone that follows its animated rotation with inertia. */
class BoneSpring {
  constructor(node, freq, zeta) {
    this.node = node;
    this.k = (2 * Math.PI * freq) ** 2;
    this.c = 2 * zeta * 2 * Math.PI * freq;
    this.q = null;
    this.w = new THREE.Vector3();
  }

  update(dt, amount) {
    const target = this.node.quaternion;
    if (!this.q || amount <= 0 || !(dt > 0)) { this.q = target.clone(); this.w.set(0, 0, 0); return; }
    const steps = Math.max(1, Math.ceil(dt / (1 / 120)));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      q1.copy(this.q).invert().premultiply(target);          // rotation still to go: target * q^-1
      if (q1.w < 0) q1.set(-q1.x, -q1.y, -q1.z, -q1.w);
      const s = Math.hypot(q1.x, q1.y, q1.z);
      const ang = 2 * Math.atan2(s, q1.w);
      // Teleports clear the spring explicitly. A large live motion
      // (e.g. vault to run) must still have a continuous elbow path.
      const f = s > 1e-6 ? Math.min(1.1, ang) / s : 2;
      this.w.x += (this.k * q1.x * f - this.c * this.w.x) * h;
      this.w.y += (this.k * q1.y * f - this.c * this.w.y) * h;
      this.w.z += (this.k * q1.z * f - this.c * this.w.z) * h;
      const wl = this.w.length();
      if (wl > 1e-6) this.q.premultiply(q2.setFromAxisAngle(v1.copy(this.w).multiplyScalar(1 / wl), wl * h)).normalize();
    }
    if (amount >= 1) target.copy(this.q); else target.slerp(this.q, amount);
  }
}

/** Poses of the jump (VRM1 convention): `lead` is the leg that goes forward. Legs stay in line, arms stay quiet. */
function airPoses(lead) {
  const trail = lead === 'left' ? 'right' : 'left';
  const rise = {
    spine: torso(-0.05), chest: torso(-0.07), upperChest: torso(-0.04), neck: torso(0.03), head: torso(0.04),
    ...arm(lead, { down: 1.12, fwd: -0.3, twist: 0.1, bend: 0.4 }),             // arm on the leading-leg side swings back
    ...arm(trail, { down: 1.12, fwd: 0.28, twist: 0.1, bend: 0.75 }),           // the other one comes forward, like in a stride
    [`${lead}UpperLeg`]: upperLeg(lead, { fwd: 0.8 }), [`${lead}LowerLeg`]: lowerLeg(1.2), [`${lead}Foot`]: footQ(0.35),
    [`${trail}UpperLeg`]: upperLeg(trail, { fwd: -0.28 }), [`${trail}LowerLeg`]: lowerLeg(0.5), [`${trail}Foot`]: footQ(0.6),
  };
  const fall = {
    spine: torso(0.05), chest: torso(0.04), upperChest: torso(0.02), neck: torso(0.02), head: torso(0.06),
    ...arm(lead, { down: 0.82, fwd: 0.05, twist: 0.1, bend: 0.35 }),            // arms open a little for balance
    ...arm(trail, { down: 0.82, fwd: 0.12, twist: 0.1, bend: 0.4 }),
    [`${lead}UpperLeg`]: upperLeg(lead, { fwd: 0.34 }), [`${lead}LowerLeg`]: lowerLeg(0.42), [`${lead}Foot`]: footQ(0.1),
    [`${trail}UpperLeg`]: upperLeg(trail, { fwd: 0.06 }), [`${trail}LowerLeg`]: lowerLeg(0.3), [`${trail}Foot`]: footQ(0.28),
  };
  return { rise, fall };
}
const AIR = { left: airPoses('left'), right: airPoses('right') };
const both = (f) => ({ ...f('left'), ...f('right') });
// a jump from standing: both legs together. Up with the arms, a slight tuck at the top, then the legs
// reach for the ground - nearly straight, toes first - so that they are there when she arrives
const HOP = {
  rise: { spine: torso(-0.06), chest: torso(-0.06), upperChest: torso(-0.03), neck: torso(0.02), head: torso(0.02),
    ...both((s) => ({ ...arm(s, { down: 0.3, yaw: 1.25, twist: 0.1, bend: 0.45 }), [`${s}UpperLeg`]: upperLeg(s, { fwd: 0.08 }), [`${s}LowerLeg`]: lowerLeg(0.22), [`${s}Foot`]: footQ(0.7) })) },
  top: { spine: torso(0.06), chest: torso(0.05), upperChest: torso(0.02), neck: torso(0.02), head: torso(0.04),
    ...both((s) => ({ ...arm(s, { down: 0.55, yaw: 1.15, twist: 0.1, bend: 0.55 }), [`${s}UpperLeg`]: upperLeg(s, { fwd: 0.55 }), [`${s}LowerLeg`]: lowerLeg(0.95), [`${s}Foot`]: footQ(0.35) })) },
  fall: { spine: torso(0.07), chest: torso(0.05), upperChest: torso(0.02), neck: torso(0.02), head: torso(0.06),
    ...both((s) => ({ ...arm(s, { down: 0.95, yaw: 0.9, twist: 0.1, bend: 0.4 }), [`${s}UpperLeg`]: upperLeg(s, { fwd: 0.2 }), [`${s}LowerLeg`]: lowerLeg(0.32), [`${s}Foot`]: footQ(0.5) })) },
};
// a long way down: the arms go out and up for balance, the legs hang ready, a little apart and bent
const DROP = { spine: torso(0.1), chest: torso(0.06), upperChest: torso(0.03), neck: torso(0.04), head: torso(0.12),
  ...both((s) => ({ ...arm(s, { down: 0.3, yaw: 0.55, twist: 0.1, bend: 0.55 }), [`${s}UpperLeg`]: upperLeg(s, { fwd: 0.42, out: 0.08 }), [`${s}LowerLeg`]: lowerLeg(0.6), [`${s}Foot`]: footQ(0.3) })) };
// ... and the moment before she lands: legs nearly straight under her, toes down, arms coming forward
const REACH = { spine: torso(0.08), chest: torso(0.05), upperChest: torso(0.02), neck: torso(0.02), head: torso(0.08),
  ...both((s) => ({ ...arm(s, { down: 0.85, yaw: 0.9, twist: 0.1, bend: 0.45 }), [`${s}UpperLeg`]: upperLeg(s, { fwd: 0.2, out: 0.05 }), [`${s}LowerLeg`]: lowerLeg(0.32), [`${s}Foot`]: footQ(0.55) })) };
// Soften the knee and bring the ball of the foot under the shin
// before the capsule touches the floor.
const TOUCHDOWN = both(s => ({
  [s + 'UpperLeg']: upperLeg(s, { fwd: 0.32, out: 0.052 }),
  [s + 'LowerLeg']: lowerLeg(0.605),
  [s + 'Foot']: footQ(-0.048),
}));
// before the jump: sink, lean forward, arms swing back (the legs bend because the pelvis is lowered)
const PREP = {
  spine: torso(0.2), chest: torso(0.1), upperChest: torso(0.04), neck: torso(-0.08), head: torso(-0.1),
  ...arm('left', { down: 1.18, fwd: -0.62, twist: 0.1, bend: 0.3 }), ...arm('right', { down: 1.18, fwd: -0.62, twist: 0.1, bend: 0.3 }),
};
// the push-off itself: legs fully extended, toes pointed, arms swing forward and up to carry her
const PUSH = {
  spine: torso(-0.06), chest: torso(-0.08), upperChest: torso(-0.04), neck: torso(0.02), head: torso(0.02),
  ...arm('left', { down: 0.92, fwd: 0.62, twist: 0.1, bend: 0.65 }), ...arm('right', { down: 0.92, fwd: 0.62, twist: 0.1, bend: 0.65 }),
  leftUpperLeg: upperLeg('left', { fwd: 0.04 }), leftLowerLeg: lowerLeg(0.06), leftFoot: footQ(0.75),
  rightUpperLeg: upperLeg('right', { fwd: 0.04 }), rightLowerLeg: lowerLeg(0.06), rightFoot: footQ(0.75),
};
// cross-section of the clothed body (rest pose, measured from the mesh): [height, half-width, half-depth, centre z]
const BODY = [[0.6, 0.092, 0.047, -0.002], [0.66, 0.111, 0.057, 0], [0.72, 0.121, 0.062, 0.001], [0.78, 0.13, 0.066, 0.003], [0.84, 0.131, 0.072, -0.002],
  [0.9, 0.12, 0.079, 0.002], [0.96, 0.107, 0.078, 0.022], [1.02, 0.105, 0.081, 0.023], [1.08, 0.093, 0.075, 0.029], [1.14, 0.099, 0.088, 0.032],
  [1.2, 0.103, 0.085, 0.024], [1.26, 0.082, 0.061, -0.002]];
const ARM_GAP = 0.008;      // air between the hand and the clothes when it passes the hip
function bodyAt(y) {
  if (y <= BODY[0][0] || y >= BODY[BODY.length - 1][0]) return null;
  let i = 0;
  while (BODY[i + 1][0] < y) i++;
  const k = (y - BODY[i][0]) / (BODY[i + 1][0] - BODY[i][0]);
  return [1, 2, 3].map((c) => BODY[i][c] + (BODY[i + 1][c] - BODY[i][c]) * k);
}

export class Character {
  constructor(avatar, world, RAPIER) {
    this.avatar = avatar;
    this.world = world;
    this.R = RAPIER;
    this.input = { move: new THREE.Vector3(), sprint: false, walk: false, crouch: false, jump: false, roll: false, slide: false, dance: false, interact: false };
    this.state = 'ground';
    this.vel = new THREE.Vector3();
    this.acc = new THREE.Vector3();    // horizontal acceleration (state of the velocity spring)
    this.yaw = 0;
    this.yawRate = 0;
    this.turnErr = 0;              // how far she still has to turn to face where she wants to go (radians, + = to her left)
    this.turnWant = 0;             // how fast she is trying to turn (rad/s): sets the pace of the steps that take her round
    this.twist = 0; this.twistV = 0;   // the trunk turned into the turn ahead of the pelvis
    this.spd = 0; this.spdA = 0;   // speed along the heading and its rate (state of the speed spring)
    this.prep = null;              // crouch before a jump
    this.crouch = 0;
    this.crouchW = 0;              // 0..1 blend into crouch locomotion
    this.pushW2 = 0;               // 0..1 blend into hands-on pushing against dynamic crates/balls
    this.pushHit = null;
    this.dancing = false;
    this.beamW = 0;                // 0..1 balancing on a narrow beam
    this.carried = null;           // { item, t, pickPos } currently carried dynamic object
    this.throwAnim = null;         // { t, dur } two-arm follow-through after throwing
    this.waterDepth = 0;
    this.wadeT = 0;
    this.sfxEvents = [];           // fine-grained audio/FX cues ({ type, ... })
    this.speed = 0;                // horizontal speed actually achieved
    this.grade = 0;                // slope of the ground ahead (rise / run), smoothed
    this.strideK = 1;              // stride length factor (shorter steps on grades)
    this.tread = 0;                // depth of the treads of the stairs she is on (0 = no stairs)
    this.treadT = 0;
    this.airW = 0;                 // weight of the jump pose
    this.prepW = 0;                // weight of the wind-up before a jump
    this.armPush = { left: 0, right: 0 };
    this.lead = 'left';            // leg that leads the jump
    this.probeT = 0;
    this.runWeight = 0;
    this.phase = 0;                // gait phase 0..1, 0 = left foot strike
    this.weights = {};             // current animation weights
    this.times = {};               // clip times of one-shots
    this.airTime = 0;
    this.sinceGround = 0;
    this.squat = 0;                // metres the pelvis is down: sinking before a jump, taking a landing
    this.prepSq = 0;
    this.hop = 0;                  // 1 = the jump was made from standing (both legs together), 0 = out of a run
    this.ikW = 1;
    this.pelvis = 0; this.pelvisV = 0;       // suspension: offset of the pelvis from its animated height
    this.dip = 0; this.dipV = 0;             // extra compression from landing impacts
    this.reach = 0;
    this.visV = 0;
    this.walking = new Walking(this);
    this.legs = new Legs(this);
    this.moves = new Moves(this);
    this.feet = this.legs.feet;
    this.cycleTime = 1;            // seconds per gait cycle right now
    this.lean = { roll: 0, pitch: 0, rollV: 0, pitchV: 0 };
    this.straighten = 0;           // how much of the actors' forward lean is being taken out (radians)
    this.debug = { feet: [], ledge: null };
    this.events = [];              // 'jump' | 'land' | 'roll' | 'climb' (for sound / HUD)
    this._move = new THREE.Vector3(); this._a = new THREE.Vector3(); this._facing = new THREE.Vector3();
    this._ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });

    const T = TUNING;
    const P = world.physics;
    this.body = P.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased());
    // the collider starts `float` above the soles: whatever is lower than that is left to the legs
    this.baseHalfHeight = (T.height - T.float - 2 * T.radius) / 2;
    this.lowHalfHeight = Math.max(0.06, (T.crouchHeight - T.float - 2 * T.radius) / 2);
    this.halfHeight = this.baseHalfHeight;
    this._lowCap = false;
    this.collider = P.createCollider(RAPIER.ColliderDesc.capsule(this.halfHeight, T.radius), this.body);
    this.kcc = P.createCharacterController(T.skin);
    this.kcc.setUp({ x: 0, y: 1, z: 0 });
    this.kcc.setSlideEnabled(true);
    this.kcc.setApplyImpulsesToDynamicBodies(true);
    this.kcc.setCharacterMass(48);
    this.feetOffset = T.float + T.radius + this.halfHeight;
    this.cosMax = Math.cos((T.maxSlope * Math.PI) / 180);
    this.teleport(...world.spawn);
    avatar.driver = (dt) => this.animate(dt);
  }

  async load(baseUrl) {
    const vrm = this.avatar.vrm;
    const hipsY = vrm.humanoid.normalizedRestPose.hips.position[1];
    this.manifest = await (await fetch(`${baseUrl}manifest.json`)).json();
    this.scale = hipsY / this.manifest.hipsHeight;
    const loader = new GLTFLoader();
    loader.register((p) => new VRMAnimationLoaderPlugin(p));
    this.clips = {};
    await Promise.all(CLIPS.map(async (name) => {
      const info = this.manifest.clips[name];
      const g = await loader.loadAsync(baseUrl + info.file);
      const clip = createVRMAnimationClip(g.userData.vrmAnimations[0], vrm);
      if (name === 'idle') recenterClip(clip);
      const action = this.avatar.mixer.clipAction(clip);
      action.play();
      action.setEffectiveWeight(0);
      const duration = info.duration ?? clip.duration;
      const v = (info.speed ?? 0) * (hipsY / (info.hipsHeight ?? this.manifest.hipsHeight));   // natural ground speed on this body
      this.clips[name] = { ...info, duration, action, v, stride: v * duration, gait: GAITS.includes(name), name };
      this.weights[name] = 0;
      this.times[name] = 0;
    }));
    this.weights.idle = 1;
    this.gaits = GAITS.map((n) => this.clips[n]).sort((a, b) => a.v - b.v);
    const rest = vrm.humanoid.normalizedRestPose;
    // ankle height above the sole in the rest pose (hips -> upper leg -> lower leg -> foot)
    this.ankleH = ['hips', 'leftUpperLeg', 'leftLowerLeg', 'leftFoot'].reduce((y, b) => y + rest[b].position[1], 0);
    const len = (b) => Math.hypot(...rest[b].position);
    this.thighLen = len('leftLowerLeg');
    this.legLen = len('leftLowerLeg') + len('leftFoot');
    const A = this.avatar;
    // secondary motion: bones that carry mass and should not follow the keyframes rigidly
    const S = (n, f, z) => new BoneSpring(A.bone(n), f, z);
    this.springs = [
      S('chest', 9, 0.8), S('neck', 8, 0.8), S('head', 7, 0.75),
      S('leftUpperArm', 6.5, 0.6), S('rightUpperArm', 6.5, 0.6), S('leftLowerArm', 6, 0.55), S('rightLowerArm', 6, 0.55),
      S('leftHand', 5, 0.5), S('rightHand', 5, 0.5),
    ];
    const relaxed = { Index: 0.22, Middle: 0.3, Ring: 0.36, Little: 0.42, Thumb: 0.25 };
    this.fingerBones = Object.entries({ ...fingers('left', relaxed), ...fingers('right', relaxed) })
      .map(([n, q]) => ({ node: A.bone(n), q: A.conv(q).clone() })).filter(f => f.node);
    const grip = { Index: 0.51, Middle: 0.6, Ring: 0.65, Little: 0.69, Thumb: 0.36 };
    this.runFingers = Object.entries({ ...fingers('left', grip), ...fingers('right', grip) })
      .map(([n, q]) => ({ node: A.bone(n), q: A.conv(q).clone() })).filter(f => f.node);
    this.v0sign = A.v0 ? -1 : 1;
    this.legs.sampleGaits();
    this.moves.measure();
    return this;
  }

  get feetY() { return this.body.translation().y - this.feetOffset; }
  get position() { const t = this.body.translation(); return new THREE.Vector3(t.x, t.y - this.feetOffset, t.z); }

  setLowCapsule(low) {
    if (this._lowCap === low) return;
    this._lowCap = low;
    const newH = low ? this.lowHalfHeight : this.baseHalfHeight;
    const dH = newH - this.halfHeight;
    this.halfHeight = newH;
    this.collider.setHalfHeight(newH);
    this.feetOffset = TUNING.float + TUNING.radius + newH;
    const cur = this.body.translation();
    this.body.setTranslation({ x: cur.x, y: cur.y + dH, z: cur.z }, true);
    this.body.setNextKinematicTranslation({ x: cur.x, y: cur.y + dH, z: cur.z });
  }

  teleport(x, y, z, yaw = 0) {
    this.dropCarried();
    this.setLowCapsule(false);
    this.body.setTranslation({ x, y: y + this.feetOffset, z }, true);
    this.body.setNextKinematicTranslation({ x, y: y + this.feetOffset, z });
    this.world.physics.propagateModifiedBodyPositionsToColliders();
    this.vel.set(0, 0, 0); this.acc.set(0, 0, 0);
    this.spd = this.spdA = 0; this.prep = null;
    this.yaw = yaw; this.yawRate = 0; this.turnErr = this.turnWant = 0; this.twist = this.twistV = 0;
    // Fast travel is a cut, not a crossfade from the previous terrain.
    // A stale sprint clip or a cached riser can otherwise move a planted
    // foot on the very first frame in the new location.
    this.speed = this.grade = this.tread = this.treadT = this.probeT = this.pushT = this.blockedT = 0;
    this.stairHold = 0;
    this.ledgeAhead = this.stepS = null;
    this.strideN = this.strideK = this.cycleTime = 1;
    this.ikW = 1;
    this.phase = this.airW = this.airTime = this.sinceGround = this.prepW = this.pushW = 0;
    this.standing = this.squaring = this.jumped = false;
    this.startFoot = 'left';
    this.straighten = this.lean.roll = this.lean.pitch = this.lean.rollV = this.lean.pitchV = 0;
    this.armPush.left = this.armPush.right = 0;
    this.sfxEvents.length = 0;
    if (this.clips) {
      for (const name of CLIPS) {
        this.weights[name] = name === 'idle' ? 1 : 0;
        this.times[name] = 0;
      }
    }
    this.visY = y; this.visV = 0;
    this.state = 'ground';
    this.pelvis = this.pelvisV = this.dip = this.dipV = this.reach = 0;
    this.squat = this.prepSq = 0;
    this.crouchW = 0; this.pushW2 = 0; this.pushHit = null; this.dancing = false;
    this.beamW = 0; this.throwAnim = null; this.waterDepth = 0;
    this.hipTransition = this.lastHip = this.flightPose = null;
    this.walking.reset();
    this.moves.reset();
    this.runWeight = 0;
    this.legs.reset(true);
    for (const s of this.springs ?? []) s.q = null;
  }

  // ---------------------------------------------------------------- queries
  ray(origin, dir, max) {
    this._ray.origin = origin;
    this._ray.dir = dir;
    const hit = this.world.physics.castRayAndGetNormal(this._ray, max, true, undefined, undefined, this.collider);
    if (!hit) return null;
    const t = hit.timeOfImpact ?? hit.toi;
    return { t, n: hit.normal, point: { x: origin.x + dir.x * t, y: origin.y + dir.y * t, z: origin.z + dir.z * t }, collider: hit.collider };
  }

  /** The walkable surface under (x, z), searched from `up` above y to `down` below it. */
  groundAt(x, y, z, up = 0.62, down = 0.65) {
    let hit = this.ray({ x, y: y + up, z }, { x: 0, y: -1, z: 0 }, up + down);
    // dynamic crates & balls resting above her feet get pushed, not climbed onto by the foot planner
    if (hit && hit.collider.parent()?.isDynamic() && hit.point.y > y + 0.14) {
      hit = this.ray({ x, y: y + 0.12, z }, { x: 0, y: -1, z: 0 }, down + 0.12);
    }
    return hit && hit.n.y > 0.35 ? hit : null;
  }

  /**
   * Regular steps under and ahead of her along `dir`: returns the depth of a tread (metres) when the
   * ground rises or falls in at least three steps of equal depth, 0 otherwise.
   */
  findTreads(pos, dir) {
    const D = 0.03, risers = [];
    let last = null;
    for (let d = -0.45; d <= 1.25; d += D) {
      const h = this.groundAt(pos.x + dir.x * d, pos.y, pos.z + dir.z * d, 0.75, 0.9);
      const y = h ? h.point.y : null;
      if (y !== null && last !== null && Math.abs(y - last) > 0.07 && Math.abs(y - last) < 0.3) risers.push({ d, up: y > last });
      last = y;
    }
    if (risers.length < 3) return 0;
    const gaps = [];
    for (let i = 1; i < risers.length; i++) { if (risers[i].up !== risers[0].up) return 0; gaps.push(risers[i].d - risers[i - 1].d); }
    const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    if (mean < 0.2 || mean > 0.55 || gaps.some((g) => Math.abs(g - mean) > 0.045)) return 0;
    return mean;
  }

  /** Is there a ledge in front that she can climb? Returns its description or null. */
  findLedge(dir, minHeight = TUNING.climbMin) {
    const T = TUNING;
    const p = this.position;
    let wall = null;
    for (const h of [0.25, 0.5, 0.8, 1.1]) {
      const hit = this.ray({ x: p.x, y: p.y + h, z: p.z }, { x: dir.x, y: 0, z: dir.z }, 1.05);
      if (hit && Math.abs(hit.n.y) < 0.35 && (!wall || hit.t < wall.t)) wall = hit;
    }
    if (!wall || wall.collider.parent()?.isDynamic()) return null;      // crates and balls get pushed, not climbed
    const n = new THREE.Vector3(wall.n.x, 0, wall.n.z).normalize();
    if (n.dot(dir) > -0.5) return null;                              // must face the wall
    const inside = { x: wall.point.x - n.x * 0.16, y: p.y + T.climbMax + 0.35, z: wall.point.z - n.z * 0.16 };
    const top = this.ray(inside, { x: 0, y: -1, z: 0 }, T.climbMax + 0.3);
    if (!top || top.n.y < 0.8) return null;
    const height = top.point.y - p.y;
    if (height < minHeight || height > T.climbMax) return null;
    // the next step of a flight of stairs is not a ledge, however far below it she still is: what
    // counts is how high it stands above the ground right in front of it
    const base = this.ray({ x: wall.point.x + n.x * 0.1, y: p.y + T.climbMax + 0.35, z: wall.point.z + n.z * 0.1 }, { x: 0, y: -1, z: 0 }, T.climbMax + 1.2);
    if (base && top.point.y - base.point.y < minHeight) return null;
    // head room on top and in front of the edge
    if (this.ray({ x: inside.x, y: top.point.y + 0.1, z: inside.z }, { x: 0, y: 1, z: 0 }, 1.5)) return null;
    // Approach an oblique ledge along the requested path if it leads
    // to a usable landing. The normal alone can lead off a slab corner.
    let stepDir = n.clone().negate();
    if (height <= T.stepMax) {
      const fits = heading => {
        for (const across of [-0.072, 0, 0.072]) {
          const x = wall.point.x + heading.x * STEP_EXIT + heading.z * across;
          const z = wall.point.z + heading.z * STEP_EXIT - heading.x * across;
          const support = this.groundAt(x, top.point.y, z, 0.16, 0.14);
          if (!support || support.n.y < this.cosMax || Math.abs(support.point.y - top.point.y) > 0.12) return false;
        }
        return true;
      };
      if (fits(dir)) stepDir = dir.clone();
      else if (!fits(stepDir)) return null;
    }
    const edgeDist = (wall.point.x - p.x) * stepDir.x + (wall.point.z - p.z) * stepDir.z;
    return { height, stepDir, top: top.point.y, normal: n, edge: new THREE.Vector3(wall.point.x, top.point.y, wall.point.z), edgeDist };
  }

  /** Is there a thin barrier (0.62 - 1.08 m) ahead with open landing space behind it for a parkour vault? */
  findVault(dir) {
    const p = this.position;
    let wall = null;
    for (const h of [0.35, 0.58, 0.8]) {
      const hit = this.ray({ x: p.x, y: p.y + h, z: p.z }, { x: dir.x, y: 0, z: dir.z }, 1.15);
      if (hit && Math.abs(hit.n.y) < 0.35 && (!wall || hit.t < wall.t)) wall = hit;
    }
    if (!wall || wall.collider.parent()?.isDynamic()) return null;
    const n = new THREE.Vector3(wall.n.x, 0, wall.n.z).normalize();
    if (n.dot(dir) > -0.55) return null;
    const mid = { x: wall.point.x - n.x * 0.13, y: p.y + 1.45, z: wall.point.z - n.z * 0.13 };
    const top = this.ray(mid, { x: 0, y: -1, z: 0 }, 1.5);
    if (!top || top.n.y < 0.85) return null;
    const height = top.point.y - p.y;
    if (height < TUNING.stepMax || height > 1.08) return null;
    // must be a thin barrier (not a 2.4 m deep ledge block or stairs): ground drops back down within 0.52 m past the front face
    const far = this.ray({ x: wall.point.x - n.x * 0.54, y: top.point.y + 0.5, z: wall.point.z - n.z * 0.54 }, { x: 0, y: -1, z: 0 }, 1.8);
    if (!far || far.point.y > top.point.y - 0.38) return null;
    // clear headroom over the barrier and landing zone
    if (this.ray({ x: mid.x, y: top.point.y + 0.08, z: mid.z }, { x: 0, y: 1, z: 0 }, 1.25)) return null;
    if (this.ray({ x: mid.x, y: top.point.y + 0.35, z: mid.z }, { x: -n.x, y: 0, z: -n.z }, 0.8)) return null;
    let depth = 0.26;
    const backHit = this.ray({ x: wall.point.x - n.x * 0.55, y: top.point.y - 0.12, z: wall.point.z - n.z * 0.55 }, { x: n.x, y: 0, z: n.z }, 0.52);
    if (backHit) depth = clamp(0.55 - backHit.t, 0.14, 0.48);
    const edgeDist = (wall.point.x - p.x) * -n.x + (wall.point.z - p.z) * -n.z;
    return { height, top: top.point.y, farY: far.point.y, depth, normal: n, edgeDist };
  }

  /** Nearest carryable dynamic object within reach in front of her, or null. */
  findPickup() {
    if (!this.world.dynamic?.length) return null;
    const p = this.position;
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    let best = null, bestScore = Infinity;
    for (const item of this.world.dynamic) {
      if (item.mass > 15) continue;
      const t = item.body.translation();
      const dx = t.x - p.x, dz = t.z - p.z, dy = t.y - p.y;
      const dist = Math.hypot(dx, dz);
      if (dist > 1.08 || dy < -0.2 || dy > 1.25) continue;
      const dot = dist > 1e-3 ? (dx * sy + dz * cy) / dist : 1;
      if (dot < 0.25) continue;
      const score = dist - dot * 0.25;
      if (score < bestScore) { bestScore = score; best = item; }
    }
    return best;
  }

  /** Flat ledge or bench (0.38 - 0.72 m above floor) right next to her to sit on, or null. */
  findSeat() {
    const p = this.position;
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    for (const [dx, dz] of [[sy, cy], [-sy, -cy]]) {
      const hit = this.ray({ x: p.x, y: p.y + 0.32, z: p.z }, { x: dx, y: 0, z: dz }, 0.72);
      if (!hit || Math.abs(hit.n.y) > 0.3 || hit.collider.parent()?.isDynamic()) continue;
      const outDir = new THREE.Vector3(hit.n.x, 0, hit.n.z).normalize();
      const inside = { x: hit.point.x - outDir.x * 0.18, y: p.y + 1.0, z: hit.point.z - outDir.z * 0.18 };
      const top = this.ray(inside, { x: 0, y: -1, z: 0 }, 1.0);
      if (!top || top.n.y < 0.9) continue;
      const front = this.ray({ x: hit.point.x + outDir.x * 0.26, y: p.y + 0.8, z: hit.point.z + outDir.z * 0.26 }, { x: 0, y: -1, z: 0 }, 1.2);
      const floorY = front ? front.point.y : p.y;
      const h = top.point.y - floorY;
      if (h < 0.38 || h > 0.72) continue;
      // headroom above the seat
      if (this.ray({ x: inside.x, y: top.point.y + 0.08, z: inside.z }, { x: 0, y: 1, z: 0 }, 1.25)) continue;
      return {
        topY: top.point.y,
        floorY,
        outDir,
        edge: new THREE.Vector3(hit.point.x, top.point.y, hit.point.z),
      };
    }
    return null;
  }

  /** Context hint for the HUD ('взять' | 'бросить' | 'сесть' | 'встать' | null). */
  contextAction() {
    if (this.state === 'sit') return 'встать';
    if (this.carried) return 'бросить';
    if (this.state !== 'ground') return null;
    if (this.findPickup()) return 'взять';
    if (this.speed < 0.5 && this.findSeat()) return 'сесть';
    return null;
  }

  pickupObject(item) {
    if (!item || this.carried) return;
    const t = item.body.translation();
    item.collider.setEnabled(false);
    item.body.setEnabled(false);
    this.carried = { item, t: 0, pickPos: new THREE.Vector3(t.x, t.y, t.z) };
    this.dancing = false;
    this.sfxEvents.push({ type: 'pickup', x: t.x, y: t.y, z: t.z });
  }

  dropCarried(impulse = null) {
    if (!this.carried) return;
    const { item } = this.carried;
    this.carried = null;
    const p = this.position;
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    const maxDist = 0.36 + item.halfH;
    const wall = this.ray({ x: p.x, y: p.y + 0.96, z: p.z }, { x: sy, y: 0, z: cy }, maxDist + 0.25);
    const d = wall ? Math.max(0.16, wall.t - item.halfH - 0.05) : maxDist;
    const rx = p.x + sy * d, ry = p.y + 0.96, rz = p.z + cy * d;
    item.body.setEnabled(true);
    item.collider.setEnabled(true);
    item.body.setTranslation({ x: rx, y: ry, z: rz }, true);
    item.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    if (impulse) {
      item.body.setLinvel(impulse, true);
      this.throwAnim = { t: 0, dur: 0.30 };
      this.sfxEvents.push({ type: 'throw', x: rx, y: ry, z: rz });
    } else {
      item.body.setLinvel({ x: this.vel.x * 0.5, y: 0.4, z: this.vel.z * 0.5 }, true);
    }
  }

  throwCarried() {
    if (!this.carried) return;
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    const vThrow = 6.2;
    this.dropCarried({
      x: sy * vThrow + this.vel.x * 0.45,
      y: 2.55,
      z: cy * vThrow + this.vel.z * 0.45,
    });
  }

  // ---------------------------------------------------------------- simulation
  /** Advance physics and the state machine. Call once per frame before avatar.update(). */
  step(dt) {
    // A zero-length frame must not reach the divisions below.
    if (!(dt > 1e-5)) return;
    dt = Math.min(dt, 1 / 30);
    const T = TUNING, inp = this.input;
    const P = this.world.physics;
    this.world.stepPlatforms?.(dt);
    const move = this._move.copy(inp.move).setY(0);
    const want = Math.min(1, move.length());
    if (want > 1e-3) move.normalize();
    const pos = this.position;
    let delta = null;        // desired translation through the collision solver
    let direct = null;       // or an explicit new position (climbing / vaulting / sitting)

    // --- water check: wading on shallow steps vs buoyant swimming in the deep end
    const waterY = this.world.waterAt?.(pos.x, pos.z) ?? null;
    this.waterDepth = waterY !== null ? Math.max(0, waterY - pos.y) : 0;
    if ((this.state === 'ground' || this.state === 'air') && waterY !== null && this.waterDepth >= 1.02) {
      this.dropCarried();
      this.prep = null;
      this.dancing = false;
      const enterSplash = this.state === 'air' && this.vel.y < -1.5;
      this.state = 'swim';
      this.sfxEvents.push({ type: 'splash', big: enterSplash, x: pos.x, y: waterY, z: pos.z });
    }

    if (this.state === 'swim') {
      if (waterY === null) {
        this.state = 'ground';
      } else {
        const floorHit = this.groundAt(pos.x, waterY, pos.z, 0.5, 2.5);
        // exit swimming back onto the pool steps once the water gets shallower than chest-height
        if (floorHit && waterY - floorHit.point.y < 0.86 && want > 0.1) {
          this.state = 'ground';
          this.vel.y = 0;
        } else {
          const swimTop = inp.sprint ? 2.15 : 1.45;
          if (want > 1e-3) {
            const err = angleDiff(Math.atan2(move.x, move.z), this.yaw);
            [this.yaw, this.yawRate] = spring(this.yaw, this.yawRate, this.yaw + err, 0.16, dt);
          } else {
            this.yawRate *= Math.exp(-dt * 8);
          }
          const goalSpd = want > 1e-3 ? swimTop * want : 0;
          [this.spd, this.spdA] = spring(this.spd, this.spdA, goalSpd, 0.22, dt);
          const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
          this.vel.x = sy * this.spd; this.vel.z = cy * this.spd;
          this.acc.set(sy * this.spdA, 0, cy * this.spdA);
          // buoyant float height: matches the 1.02 m entry depth so there is no plunge on entry
          const floatGoal = waterY - 1.02;
          const [y1, vy1] = spring(pos.y, this.vel.y, floatGoal, 0.16, dt);
          this.vel.y = vy1;
          this.kcc.computeColliderMovement(this.collider, { x: this.vel.x * dt, y: y1 - pos.y, z: this.vel.z * dt }, this.R.QueryFilterFlags.EXCLUDE_SENSORS);
          const m = this.kcc.computedMovement();
          const curT = this.body.translation();
          this.body.setNextKinematicTranslation({ x: curT.x + m.x, y: curT.y + m.y, z: curT.z + m.z });
          this.speed = Math.hypot(m.x, m.z) / dt;
          this.wadeT -= dt;
          if (this.wadeT <= 0 && (this.speed > 0.2 || Math.random() < 0.04)) {
            this.wadeT = this.speed > 0.3 ? 0.36 : 0.9;
            this.sfxEvents.push({ type: 'wade', x: curT.x, y: waterY, z: curT.z, speed: Math.max(0.6, this.speed) });
          }
        }
      }
    }

    if (this.state === 'ground' || this.state === 'air') {
      const grounded = this.state === 'ground';
      // --- slope of the ground ahead: uphill costs speed, like it costs a person effort
      let slow = 1;
      if (grounded) {
        const dir = this.speed > 0.3 ? this._a.set(this.vel.x, 0, this.vel.z).normalize() : this._a.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
        const here = this.groundAt(pos.x, pos.y, pos.z), ahead = this.groundAt(pos.x + dir.x * 0.4, pos.y, pos.z + dir.z * 0.4);
        const g = here && ahead ? clamp((ahead.point.y - here.point.y) / 0.4, -1, 1) : 0;
        // Look a stride ahead so the terrain solver takes over before a riser.
        const look = clamp(this.speed * 0.48, 1, 1.65);
        const aheadStep = this.speed > 1.6 && this.groundAt(pos.x + dir.x * look, pos.y, pos.z + dir.z * look, 0.85);
        this.flatPath = !!(here && ahead && aheadStep &&
          Math.min(here.n.y, ahead.n.y, aheadStep.n.y) > 0.999 &&
          Math.abs(here.point.y - ahead.point.y) < 0.025 && Math.abs(here.point.y - aheadStep.point.y) < 0.025);
        this.grade += (g - this.grade) * damp(6, dt);
        slow = this.grade > 0 ? 1 / (1 + T.uphillSlow * this.grade) : 1 / (1 + T.downhillSlow * -this.grade);
        this.treadT -= dt;
        if (this.treadT <= 0) {
          this.treadT = 0.10;
          this.tread = this.speed > 0.3 ? this.findTreads(pos, dir) : 0;
          // Brake *before* the first riser. At sprint speed the previous
          // probe was less than a single support phase from the stairs.
          const approaching = !inp.walk && want > 0.35 && dir.dot(move) > 0.8;
          const stairsAhead = !!this.tread || (approaching && [0.65, 1.25].some(d => {
            const p = pos.clone().addScaledVector(dir, d);
            const far = this.groundAt(p.x + dir.x * 0.96, pos.y, p.z + dir.z * 0.96, 0.9, 0.94);
            return far && Math.abs(far.point.y - pos.y) > 0.18 && this.findTreads(p, dir);
          }));
          // Keep the short cadence over the top step while the rear
          // ankle is still on a lower tread.
          if (stairsAhead) this.stairHold = T.stairHold;
        }
        this.stairHold = Math.max(0, this.stairHold - dt);
      } else this.grade += (0 - this.grade) * damp(6, dt);
      const lowCeil = grounded && (this._lowCap || inp.crouch) && !!this.ray({ x: pos.x, y: pos.y + 0.52, z: pos.z }, { x: 0, y: 1, z: 0 }, 0.94);
      const crouching = grounded && (inp.crouch || lowCeil);
      if (inp.dance && grounded && want < 0.1 && !crouching) { this.dancing = !this.dancing; this.times.dance = 0; }
      if (!grounded || want > 0.1 || crouching || inp.jump || inp.roll || inp.slide) this.dancing = false;

      // narrow balance beam detection: ground drops away > 30 cm on both sides within 22 cm
      let onBeam = false;
      if (grounded && !crouching && this.waterDepth < 0.02) {
        const lx = Math.cos(this.yaw) * 0.22, lz = -Math.sin(this.yaw) * 0.22;
        const gL = this.groundAt(pos.x + lx, pos.y, pos.z + lz, 0.25, 0.32);
        const gR = this.groundAt(pos.x - lx, pos.y, pos.z - lz, 0.25, 0.32);
        onBeam = !gL && !gR && !!this.groundAt(pos.x, pos.y, pos.z, 0.25, 0.25);
      }
      this.beamW += ((onBeam ? 1 : 0) - this.beamW) * damp(8, dt);

      // wading in shallow water: gentle drag + water ripples
      if (grounded && waterY !== null && this.waterDepth > 0.06) {
        this.wadeT -= dt;
        if (this.wadeT <= 0 && this.speed > 0.25) {
          this.wadeT = 0.34;
          this.sfxEvents.push({ type: 'wade', x: pos.x, y: waterY, z: pos.z, speed: this.speed });
        }
      }

      // detect pushing against a dynamic crate or ball right in front of her (skipped while carrying an object)
      let dynPush = null;
      if (grounded && !crouching && !this.carried && want > 0.15) {
        const syP = Math.sin(this.yaw), cyP = Math.cos(this.yaw);
        if (move.x * syP + move.z * cyP > 0.45) {
          for (const h of [0.82, 0.52, 0.34]) {
            const dh = this.ray({ x: pos.x, y: pos.y + h, z: pos.z }, { x: syP, y: 0, z: cyP }, 0.56);
            if (dh && dh.collider.parent()?.isDynamic()) {
              const topH = this.ray({ x: dh.point.x + syP * 0.08, y: pos.y + 1.45, z: dh.point.z + cyP * 0.08 }, { x: 0, y: -1, z: 0 }, 1.3);
              const topY = topH && topH.collider.parent()?.isDynamic() ? topH.point.y - pos.y : h + 0.15;
              dynPush = { dist: dh.t, h: Math.min(topY - 0.04, 1.12), topY, body: dh.collider.parent() };
              break;
            }
          }
        }
      }
      this.pushHit = dynPush ?? this.pushHit;
      this.pushW2 += ((dynPush ? 1 : 0) - this.pushW2) * damp(dynPush ? 10 : 8, dt);
      this._pushingDyn = !!dynPush;
      if (dynPush?.body && dynPush.dist < 0.48 && this.pushW2 > 0.25) {
        const b = dynPush.body;
        const lv = b.linvel();
        const syP = Math.sin(this.yaw), cyP = Math.cos(this.yaw);
        const along = lv.x * syP + lv.z * cyP;
        const pushGoal = Math.min(1.05, Math.max(0.45, this.spd));
        if (along < pushGoal) {
          const imp = Math.min(b.mass() * (pushGoal - along), 220 * dt);
          b.applyImpulse({ x: syP * imp, y: 0, z: cyP * imp }, true);
        }
      }

      const baseTop = crouching ? T.crouch : inp.sprint && !this.carried ? T.sprint
        : inp.walk ? T.walk : T.walk + (T.jog - T.walk) * smoothstep(0.35, 0.9, want);
      const beamCap = this.beamW > 0.25 ? Math.min(baseTop, 1.08) : baseTop;
      const carryCap = this.carried ? Math.min(beamCap, 2.2) : beamCap;
      const wadeSlow = this.waterDepth > 0.05 ? 1 - 0.42 * clamp(this.waterDepth, 0, 0.95) : 1;
      const pushCap = dynPush ? Math.min(carryCap, 1.35) : carryCap;
      const stairs = this.stairHold > 0 && !inp.walk;
      const top = Math.min(pushCap * slow, stairs ? (inp.sprint ? T.stairSprint : T.stairJog) : Infinity) * wadeSlow * this.moves.landSlow();
      if (grounded) {
        // --- steering: she runs where she faces, and she can only face where her legs have stepped her
        //     round to. The heading follows the stick at a rate that
        //       - legs can step (quicker on the spot than in stride),
        //       - her grip allows at this speed (v * omega <= latAccel: a turn at a run is an arc),
        //       - builds up and eases out (a body has inertia about its long axis too).
        //     A sharp turn is taken slowly: she brakes for it, and from a standstill she turns round
        //     before she walks off.
        let goal = 0, turning = false;
        const stand = 1 - smoothstep(0.15, 0.8, this.spd);
        const legs = T.turnStride + (T.turnStand - T.turnStride) * (1 - smoothstep(0.15, 1.0, this.spd));
        const wMax = Math.min(legs, T.latAccel / Math.max(this.spd, 0.5));
        const aMax = T.turnAccel * (0.3 + (0.7 * wMax) / T.turnStand);
        if (want > 1e-3) {
          const err = angleDiff(Math.atan2(move.x, move.z), this.yaw), e = Math.abs(err);
          this.turnErr = err;
          this.turnWant = Math.min(wMax, e / T.turnTime);
          // the pelvis turns over the feet that are on the ground, as far as their hips rotate: at the end
          // of that range the turn waits for the next step (until then the foot can only pivot a little)
          const room = this.legs.turnRoom(Math.sign(err));
          const wGoal = Math.sign(err) * Math.min(this.turnWant, T.turnPivot + Math.min(room / 0.1, Math.sqrt(2 * aMax * room)));
          this.yawRate += clamp(wGoal - this.yawRate, -aMax * dt, aMax * dt);
          this.yaw += this.yawRate * dt;
          const inStride = 1 - 0.75 * smoothstep(0.5, 2.6, e), fromRest = 1 - smoothstep(0.35, 1.2, e);
          goal = top * (inStride + (fromRest - inStride) * stand);
          turning = e > 0.5;
        } else {
          this.turnErr = this.turnWant = 0;
          this.yawRate -= clamp(this.yawRate, -aMax * dt, aMax * dt);
          this.yaw += this.yawRate * dt;
        }
        if (this.prep) goal *= 0.85;
        // she sees what she is running into: a wall or a slope too steep to climb slows her down before
        // she reaches it, instead of stopping her dead
        let braking = false;
        if (this.spd > 0.6) {
          const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw), far = 0.4 + this.spd * 0.22;
          let near = Infinity;
          for (const h of [T.float + 0.06, 0.95]) {
            const w = this.ray({ x: pos.x, y: pos.y + h, z: pos.z }, { x: sy, y: 0, z: cy }, far + T.radius);
            if (!w || Math.abs(w.n.y) >= 0.35 || w.collider.parent()?.isDynamic() || w.n.x * sy + w.n.z * cy > -0.5) continue;
            // (a riser of a flight of stairs is not a wall: what counts is how far it stands above the ground in front of it)
            const top = this.ray({ x: w.point.x + sy * 0.08, y: pos.y + 1.6, z: w.point.z + cy * 0.08 }, { x: 0, y: -1, z: 0 }, 2.2);
            const foot = this.ray({ x: w.point.x - sy * 0.1, y: pos.y + 1.6, z: w.point.z - cy * 0.1 }, { x: 0, y: -1, z: 0 }, 2.6);
            const rise = top && foot ? top.point.y - foot.point.y : Infinity;
            let vaultable = false;
            if (!this.carried && !crouching && want > 0.3 && this.spd > 1.45 && rise >= T.stepMax && rise <= 1.08) {
              const behind = this.ray({ x: w.point.x + sy * 0.54, y: top.point.y + 0.5, z: w.point.z + cy * 0.54 }, { x: 0, y: -1, z: 0 }, 1.8);
              vaultable = !!behind && behind.point.y < top.point.y - 0.38
                && !this.ray({ x: w.point.x + sy * 0.13, y: top.point.y + 0.08, z: w.point.z + cy * 0.13 }, { x: 0, y: 1, z: 0 }, 1.25);
            }
            if (!vaultable && rise > T.float) near = Math.min(near, w.t - T.radius);
          }
          for (const d of [0.3, 0.5, 0.7, 0.9, 1.15]) {
            if (d > far) break;
            const g = this.ray({ x: pos.x + sy * d, y: pos.y + 1.1, z: pos.z + cy * d }, { x: 0, y: -1, z: 0 }, 1.6);
            if (g && g.n.y < this.cosMax && g.n.y > 0.05 && g.point.y > pos.y + 0.12) {
              // (not the bevelled edge of something low she will simply step onto)
              const g2 = this.ray({ x: pos.x + sy * (d + 0.35), y: pos.y + 1.3, z: pos.z + cy * (d + 0.35) }, { x: 0, y: -1, z: 0 }, 1.8);
              if (!g2 || g2.n.y < this.cosMax || g2.point.y > pos.y + T.float) near = Math.min(near, d - 0.12);
              break;
            }
          }
          if (near < far) { braking = goal > 3.2 * near; goal = Math.min(goal, Math.max(0.25, 3.2 * Math.max(0, near - 0.08))); }
        }
        // (slowing down for a turn takes a couple of steps, it is not an emergency stop)
        [this.spd, this.spdA] = spring(this.spd, this.spdA, goal, (braking || (stairs && this.spd > 1.65)) ? 0.06 : turning && goal < this.spd ? 0.17 : T.velHalflife * (inp.sprint ? 1.5 : 1), dt);
        const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
        this.vel.x = sy * this.spd; this.vel.z = cy * this.spd;
        this.acc.set(sy * this.spdA, 0, cy * this.spdA);
      } else {
        // --- in the air: little control, the velocity only drifts towards the stick
        const tx = want > 1e-3 ? move.x * top : this.vel.x, tz = want > 1e-3 ? move.z * top : this.vel.z;
        [this.vel.x, this.acc.x] = spring(this.vel.x, this.acc.x, tx, T.airHalflife, dt);
        [this.vel.z, this.acc.z] = spring(this.vel.z, this.acc.z, tz, T.airHalflife, dt);
        this.turnErr = this.turnWant = 0;
        if (want > 1e-3) [this.yaw, this.yawRate] = spring(this.yaw, this.yawRate, this.yaw + angleDiff(Math.atan2(move.x, move.z), this.yaw), T.turnHalflife * 3, dt);
        this.spd = Math.max(0, this.vel.x * Math.sin(this.yaw) + this.vel.z * Math.cos(this.yaw));
        this.spdA = 0;
      }
      // --- actions
      const facing = this._facing.set(Math.sin(this.yaw), 0, Math.cos(this.yaw));
      const lowBlocked = grounded && this._lowCap && !!this.ray({ x: pos.x, y: pos.y + 0.52, z: pos.z }, { x: 0, y: 1, z: 0 }, 0.94);
      // context interact (KeyF): throw carried -> pick up object -> sit on ledge/bench
      if (inp.interact && grounded && !lowBlocked) {
        if (this.carried) this.throwCarried();
        else {
          const item = this.findPickup();
          if (item) this.pickupObject(item);
          else if (!crouching && this.speed < 0.65) {
            const seat = this.findSeat();
            if (seat) this.startSit(seat);
          }
        }
      }

      // a low ledge in her way is stepped onto without asking; a thin barrier at a run is vaulted over;
      // a higher solid ledge is climbed on Space, or by herself when she keeps walking into it
      let ahead = null;
      const vaultBarrier = grounded && !this.carried && !inp.crouch && !lowBlocked && this.spd > 1.65 && want > 0.3
        ? this.findVault(want > 1e-3 ? move.clone() : facing.clone())
        : null;
      if (grounded && want > 0.2 && !inp.crouch && !lowBlocked && !this.carried) {
        this.probeT -= dt;
        if (this.probeT <= 0 || inp.jump) { this.probeT = 0.06; this.ledgeAhead = this.findLedge(move.clone(), T.float); }
        ahead = this.ledgeAhead;
      } else this.ledgeAhead = null;
      // time spent walking into a ledge that is too high to step onto
      this.pushT = ahead && ahead.height > T.stepMax && ahead.edgeDist < 0.6 && this.speed < 0.5 ? (this.pushT ?? 0) + dt : 0;
      if (this.state !== 'ground' && this.state !== 'air') {
        // entered sit or another state via context interact
      } else if (vaultBarrier && (vaultBarrier.edgeDist < 0.74 || (inp.jump && vaultBarrier.edgeDist < 0.95))) {
        this.startVault(vaultBarrier);
      } else if (inp.slide && grounded && this.spd > 1.8 && !this.carried) {
        this.prep = null;
        this.startSlide(want > 1e-3 ? move.clone() : facing.clone());
      } else if (ahead && ahead.height <= T.stepMax && ahead.edgeDist < 0.4 + this.speed * 0.07) this.startStep(ahead);
      else if (ahead && this.pushT > T.autoClimb) this.startClimb(ahead);
      else if (inp.jump && !lowBlocked && (grounded || this.sinceGround < T.coyote || this.state === 'air')) {
        const ledge = !this.carried ? this.findLedge(want > 1e-3 ? move.clone() : facing.clone()) : null;
        if (ledge && ledge.edgeDist < (grounded ? 0.95 : 0.7)) this.startClimb(ledge);
        else if ((grounded || this.sinceGround < T.coyote) && !this.prep) {
          // nobody takes off from straight legs: sink first, then push (quicker and shallower when already running)
          const run = smoothstep(1.2, 3.2, this.spd);
          this.prep = { t: 0, dur: T.jumpPrep * (1 - 0.5 * run), depth: 0.21 - 0.1 * run };
        }
      } else if (inp.roll && grounded) {
        this.dropCarried();
        this.prep = null;
        this.startRoll(want > 1e-3 ? move.clone() : facing.clone());
      }
      if (this.prep && this.state === 'ground') {
        // Sample the end of the push on the ground. The following
        // physics interval is the first one spent in the air.
        if (this.prep.t >= this.prep.dur - 1e-6) {
          this.prep = null;
          this.lead = this.phase < 0.25 || this.phase >= 0.75 ? 'left' : 'right';     // the leg that is in front right now
          this.vel.y = T.jumpSpeed;
          this.state = 'air';
          this.airTime = 0;
          this.sinceGround = 1;
          this.jumped = true;
          this.hop = 1 - smoothstep(0.8, 2.0, this.spd);
          this.moves.land = null;
          this.events.push('jump');
          this.sfxEvents.push({ type: 'jump', x: pos.x, y: pos.y, z: pos.z });
        } else this.prep.t = Math.min(this.prep.dur, this.prep.t + dt);
      } else if (this.state !== 'ground') this.prep = null;
      if (this.state === 'ground' || this.state === 'air') delta = { x: this.vel.x * dt, z: this.vel.z * dt };
    }

    if (this.state === 'roll') {
      const r = this.rollS;
      const c = this.clips.roll;
      const t0 = r.t;
      r.t = Math.min(c.duration, r.t + dt * T.rollRate);
      const s = (this.rootAt(c, r.t).z - this.rootAt(c, t0).z) * r.k;
      this.vel.x = (r.dir.x * s) / dt; this.vel.z = (r.dir.z * s) / dt;
      this.acc.set(0, 0, 0);
      delta = { x: r.dir.x * s, z: r.dir.z * s };
      this.yaw += angleDiff(Math.atan2(r.dir.x, r.dir.z), this.yaw) * Math.min(1, 20 * dt);
      this.yawRate = 0;
      const canExit = r.t > c.duration * 0.66 && want > 0.2;          // run out of the roll early
      if (r.t >= c.duration - 1e-3 || canExit) {
        this.state = r.grounded ? 'ground' : 'air';
        this.spd = canExit ? T.walk : 0; this.spdA = 0;
        this.vel.x = r.dir.x * this.spd; this.vel.z = r.dir.z * this.spd;
      }
    }

    if (this.state === 'step') {
      // stepping onto a low ledge. The legs set the pace: the leading foot goes up onto the ledge while
      // the body waits behind it, then the weight moves over that foot and the body rises as the leg
      // straightens, and the other foot follows. The pelvis height itself comes from the feet (legs.js).
      const s = this.stepS;
      s.t = Math.min(s.dur, s.t + dt);
      direct = this.stepPath(s.t);
      s.phase = s.t < s.t1 ? s.phase0 + s.dLead * (s.t / s.t1) : s.phase0 + s.dLead + 0.5 * ((s.t - s.t1) / (s.dur - s.t1));
      [this.yaw, this.yawRate] = spring(this.yaw, this.yawRate, this.yaw + angleDiff(s.yaw, this.yaw), 0.08, dt);
      const before = this.stepPath(Math.max(0, s.t - dt));
      const v = Math.hypot(direct.x - before.x, direct.z - before.z) / dt;
      this.vel.set(s.dir.x * v, 0, s.dir.z * v);
      this.acc.set(0, 0, 0);
      if (s.t >= s.dur) {
        s.finish = true; // pose the last frame over the top before giving back control
        this.state = 'ground';
        this.spd = Math.min(v, TUNING.walk);
        this.spdA = this.blockedT = 0;
      }
    }

    if (this.state === 'climb') {
      // getting onto a ledge with the hands (moves.js): the root goes with the pelvis along its path
      const s = this.moves.mantle;
      s.t = Math.min(s.dur, s.t + dt);
      direct = this.moves.mantleRoot(s.t);
      this.yaw += angleDiff(s.yaw, this.yaw) * Math.min(1, 18 * dt);
      this.yawRate = 0;
      if (s.t >= s.dur - 1e-4) {
        this.state = 'ground';
        this.spd = this.spdA = 0;
        this.vel.set(0, 0, 0); this.acc.set(0, 0, 0);
        this.phase = 0; this.standing = false;
        // the feet stand where the climb put them: the leg solver takes them over as they are
        const feet = this.moves.mantleFeet();
        this.legs.reset();
        for (const side of ['left', 'right']) this.feet[side].adopt = feet[side];
        this.ikW = 1;
        this.moves.mantle = null;
      }
    }

    if (this.state === 'vault') {
      const s = this.moves.vault;
      let vaultDone = false;
      s.t = Math.min(s.dur, s.t + dt);
      direct = this.moves.vaultRoot(s.t);
      this.yaw += angleDiff(s.yaw, this.yaw) * Math.min(1, 20 * dt);
      this.yawRate = 0;
      if (s.t >= s.dur - 1e-4) {
        vaultDone = true;
        this.state = 'ground';
        this.spd = s.exitSpeed;
        this.spdA = 0;
        this.vel.set(s.dir.x * this.spd, 0, s.dir.z * this.spd);
        this.acc.set(0, 0, 0);
        this.legs.reset();
        this.ikW = 1;
        this.phase = (s.hs > 0 ? 0.535 : 0.035) - dt / 0.68;
        this.runWeight = 1;
        this.strideN = 1;
        this.flatPath = true;
        this.moves.vault = null;
        this.sfxEvents.push({ type: 'land', v: 2.2, x: direct.x, y: direct.y, z: direct.z });
      }
      if (vaultDone) direct.exitSpeed = s.exitSpeed;
    }

    if (this.state === 'sit') {
      const s = this.moves.sit;
      s.t += dt;
      if (s.phase === 'down' && s.t >= s.durDown) { s.phase = 'idle'; s.t = 0; }
      if (s.phase === 'idle' && (want > 0.22 || inp.jump || inp.interact || inp.roll)) this.moves.beginStandUp();
      direct = this.moves.sitRoot();
      this.yaw += angleDiff(s.yaw, this.yaw) * Math.min(1, 14 * dt);
      this.yawRate = 0;
      this.vel.set(0, 0, 0); this.acc.set(0, 0, 0); this.spd = this.spdA = 0;
      if (s.phase === 'up' && s.t >= s.durUp) {
        this.state = 'ground';
        this.legs.reset();
        this.ikW = 1;
        this.moves.sit = null;
      }
    }

    if (this.state === 'slide') {
      const s = this.slideS;
      s.t += dt;
      const u = clamp(s.t / s.dur, 0, 1);
      const v = s.v0 + (T.crouch - s.v0) * (u * (2 - u));
      this.vel.x = s.dir.x * v; this.vel.z = s.dir.z * v;
      this.acc.set(0, 0, 0);
      delta = { x: this.vel.x * dt, z: this.vel.z * dt };
      this.yaw += angleDiff(Math.atan2(s.dir.x, s.dir.z), this.yaw) * Math.min(1, 20 * dt);
      this.yawRate = 0;
      if (s.t >= s.dur || (inp.jump && s.t > 0.25)) {
        const underLow = !!this.ray({ x: pos.x, y: pos.y + 0.52, z: pos.z }, { x: 0, y: 1, z: 0 }, 0.94);
        this.state = s.grounded ? 'ground' : 'air';
        this.spd = underLow || inp.crouch ? T.crouch : Math.max(v, want > 0.2 ? T.walk : 0);
        this.spdA = 0;
        if (underLow) this.crouchW = 1;
        this.vel.x = s.dir.x * this.spd; this.vel.z = s.dir.z * this.spd;
      }
    }

    const wantLow = this.state === 'slide' || (this.state === 'ground' && (inp.crouch || (this._lowCap && !!this.ray({ x: pos.x, y: pos.y + 0.52, z: pos.z }, { x: 0, y: 1, z: 0 }, 0.94))));
    this.setLowCapsule(wantLow);
    this.crouchW += ((this.state === 'ground' && wantLow ? 1 : 0) - this.crouchW) * damp(10, dt);
    // --- move the capsule
    const cur = this.body.translation();
    if (direct) {
      this.body.setNextKinematicTranslation({ x: direct.x, y: direct.y + this.feetOffset, z: direct.z });
      this.speed = direct.exitSpeed ?? Math.hypot(direct.x - cur.x, direct.z - cur.z) / dt;
    } else if (delta) {
      this.advance(delta.x, delta.z, dt, pos);
      // pressed against a wall for a moment: stop "running" on the spot
      if (this.state === 'ground' && !this._pushingDyn) {
        const hv = Math.hypot(this.vel.x, this.vel.z);
        this.blockedT = hv > 0.3 && this.speed < hv * 0.3 ? (this.blockedT ?? 0) + dt : 0;
        if (this.blockedT > 0.18) { this.spd *= Math.max(this.speed / hv, 0.15); this.spdA = 0; }
      } else this.blockedT = 0;
    }
    // update carried dynamic item position in front of her chest
    if (this.carried) {
      this.carried.t = Math.min(1, this.carried.t + dt / 0.26);
      const { item, pickPos, t: ct } = this.carried;
      const k = smoothstep(0, 1, ct);
      const tCur = this.body.translation();
      const fy = tCur.y - this.feetOffset;
      const syC = Math.sin(this.yaw), cyC = Math.cos(this.yaw);
      const holdD = 0.28 + item.width * 0.5;
      const gx = tCur.x + syC * holdD, gy = fy + 0.95, gz = tCur.z + cyC * holdD;
      const cx = pickPos.x + (gx - pickPos.x) * k;
      const cy = pickPos.y + (gy - pickPos.y) * k + 0.08 * Math.sin(Math.PI * k);
      const cz = pickPos.z + (gz - pickPos.z) * k;
      item.body.setTranslation({ x: cx, y: cy, z: cz }, false);
      q1.setFromAxisAngle(UP, this.yaw);
      item.body.setRotation({ x: q1.x, y: q1.y, z: q1.z, w: q1.w }, false);
      if (item.mesh) {
        item.mesh.position.set(cx, cy, cz);
        item.mesh.quaternion.copy(q1);
      }
    }
    if (this.throwAnim) {
      this.throwAnim.t += dt;
      if (this.throwAnim.t >= this.throwAnim.dur) this.throwAnim = null;
    }

    P.timestep = dt;
    P.step();
    this.world.syncDynamic?.();

    if (this.state === 'air') this.airTime += dt;
    this.sinceGround = this.state === 'ground' ? 0 : this.sinceGround + dt;
    if (this.feetY < -25) this.teleport(...this.world.spawn);

    // --- place the avatar
    const t = this.body.translation();
    this.visY = t.y - this.feetOffset;                  // already smooth: it is the suspension's output
    this.avatar.root.position.set(t.x, this.visY, t.z);

    // --- inertia: lean against acceleration, bank into turns, lean into slopes
    const on = this.state === 'ground' ? 1 : 0;
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
    const aF = this.acc.x * sy + this.acc.z * cy;                               // forward acceleration
    const aL = this.acc.x * cy - this.acc.z * sy + this.yawRate * this.speed;   // lateral (to her left), incl. centripetal
    const pitchGoal = clamp(aF * 0.008 + this.grade * 0.2 * Math.min(1, this.speed), -0.08, 0.12) * on;
    // towards the centre of the turn, like a runner or a cyclist: tan(lean) = v * omega / g. Only a
    // part of that angle is shown: the rest of the balance is kept by where the feet are put
    const bankMax = (T.bankMax * Math.PI) / 180;
    const rollGoal = clamp(Math.atan(aL / 9.81) * T.bank, -bankMax, bankMax) * on;
    [this.lean.pitch, this.lean.pitchV] = spring(this.lean.pitch, this.lean.pitchV, pitchGoal, 0.16, dt);
    [this.lean.roll, this.lean.rollV] = spring(this.lean.roll, this.lean.rollV, rollGoal, 0.16, dt);
    // the body banks as a whole, pivoting at the feet (the legs are re-planted by the foot IK)
    this.avatar.root.quaternion.setFromAxisAngle(UP, this.yaw).multiply(q1.setFromAxisAngle(v1.set(0, 0, 1), -this.lean.roll * 0.65));
    inp.jump = inp.roll = inp.slide = inp.dance = inp.interact = false;   // edge-triggered
  }

  /**
   * Horizontal move through the collision solver plus the vertical dynamics:
   * on the ground the body rides on a spring-damper above the surface under it, in the air it falls.
   */
  advance(dx, dz, dt, pos) {
    const T = TUNING;
    const rolling = this.state === 'roll', sliding = this.state === 'slide';
    let airborne = this.state === 'air' || (rolling && !this.rollS.grounded) || (sliding && !this.slideS.grounded);
    const y0 = pos.y;
    // ground too steep to walk on stops the motion into it (the capsule itself floats above it)
    const len = Math.hypot(dx, dz);
    if (len > 1e-6 && !airborne) {
      const a = this.ray({ x: pos.x + (dx / len) * 0.18, y: y0 + 0.75, z: pos.z + (dz / len) * 0.18 }, { x: 0, y: -1, z: 0 }, 1.2);
      // ... if it keeps rising: half a metre on it is still steep, or higher than her legs can take
      const far = a && a.n.y < this.cosMax ? this.ray({ x: pos.x + (dx / len) * 0.5, y: y0 + 1.1, z: pos.z + (dz / len) * 0.5 }, { x: 0, y: -1, z: 0 }, 1.6) : null;
      if (a && a.n.y < this.cosMax && a.n.y > 0.05 && a.point.y > y0 + 0.03 && (!far || far.n.y < this.cosMax || far.point.y > y0 + T.float)) {
        const ul = Math.hypot(a.n.x, a.n.z) || 1, ux = -a.n.x / ul, uz = -a.n.z / ul;   // uphill
        const d = dx * ux + dz * uz;
        if (d > 0) { dx -= ux * d; dz -= uz * d; }
      }
    }
    const probe = 0.75 + (airborne ? Math.max(0.02, -this.vel.y * dt + 0.02) : T.snap);
    const hit = this.ray({ x: pos.x, y: y0 + 0.75, z: pos.z }, { x: 0, y: -1, z: 0 }, probe);
    let y1 = y0, landed = 0, impactTime = 0;
    let pdx = 0, pdy = 0, pdz = 0;
    if (!airborne) {
      if (!hit) { airborne = true; this.vel.y = Math.min(this.vel.y, 0.5); }
      else {
        const plat = this.world.platformFor?.(hit.collider);
        if (plat) {
          pdx = plat.delta.x; pdy = plat.delta.y; pdz = plat.delta.z;
          dx += pdx; dz += pdz;
          this.legs.shiftSupport(pdx, pdy, pdz);
        }
        [y1, this.vel.y] = spring(y0 + pdy, this.vel.y, hit.point.y + pdy, T.rideHalflife, dt);
        if (hit.n.y < this.cosMax) {                       // standing on a slope that is too steep: slide down
          const ul = Math.hypot(hit.n.x, hit.n.z) || 1;
          const down = this.ray({ x: pos.x + (hit.n.x / ul) * 0.25, y: y0 + 0.75, z: pos.z + (hit.n.z / ul) * 0.25 }, { x: 0, y: -1, z: 0 }, 1.6);
          if (!down || down.n.y < this.cosMax) { dx += (hit.n.x / ul) * 3.5 * dt; dz += (hit.n.z / ul) * 3.5 * dt; }   // (not on the edge of a kerb)
        }
      }
    }
    if (airborne) {
      y1 = y0 + (this.vel.y - 0.5 * T.gravity * dt) * dt;
      this.vel.y -= T.gravity * dt;
      if (hit && this.vel.y <= 0 && y1 <= hit.point.y) {
        // Only the part of this interval *after* contact belongs to the
        // landing squat. Counting a second full tick caused a visible pop.
        const impactV = Math.sqrt(Math.max(0, this.vel.y ** 2 - 2 * T.gravity * Math.max(0, hit.point.y - y1)));
        const remaining = clamp((-this.vel.y - impactV) / T.gravity, 0, dt);
        impactTime = dt - remaining;
        y1 = hit.point.y; landed = -this.vel.y - remaining * T.gravity;
        this.vel.y = 0; airborne = false;
      }
    }
    this.kcc.computeColliderMovement(this.collider, { x: dx, y: y1 - y0, z: dz }, this.R.QueryFilterFlags.EXCLUDE_SENSORS);
    const m = this.kcc.computedMovement();
    // --- move the capsule
    const cur = this.body.translation();
    if (y1 > y0 && m.y < (y1 - y0) * 0.5 && this.vel.y > 0) this.vel.y = 0;       // head hit a ceiling
    this.body.setNextKinematicTranslation({ x: cur.x + m.x, y: cur.y + m.y, z: cur.z + m.z });
    this.speed = Math.hypot(m.x - pdx, m.z - pdz) / dt;

    if (rolling) { this.rollS.grounded = !airborne; return; }
    if (sliding) { this.slideS.grounded = !airborne; return; }
    if (this.state === 'ground' && airborne) { this.state = 'air'; this.airTime = 0; this.jumped = false; }
    else if (this.state === 'air' && !airborne) {
      this.state = 'ground';
      // the legs take the landing (moves.js): the pelvis goes on down at the speed she arrived with,
      // braked over a distance that grows with it - from a dip of the knees to a squat with the hands down
      this.moves.startLanding(landed, this.speed);
      if (this.moves.land) this.moves.land.t = -impactTime;
      this.landed = landed;
      // (a hard landing takes her speed: she comes down where she lands)
      if (this.moves.land) { const k = 1 - 0.85 * this.moves.land.stop; this.spd *= k; this.vel.x *= k; this.vel.z *= k; }
      this.ikW = 1;
      if (landed > 3.4) this.events.push('land');
      if (landed > 1.1) this.sfxEvents.push({ type: 'land', v: landed, x: cur.x + m.x, y: y1, z: cur.z + m.z });
    }
  }

  /** Where she will be facing `t` seconds from now: she goes on turning until she faces where she is going. */
  predictYaw(t) {
    if (this.state !== 'ground') return this.yaw;
    const d = this.yawRate * t, e = this.turnErr;
    return this.yaw + (d * e > 0 ? Math.sign(d) * Math.min(Math.abs(d), Math.abs(e)) : 0);
  }

  rootAt(clip, time) {
    const rm = clip.rootMotion;
    const x = Math.min(rm.length - 1.0001, Math.max(0, time * this.manifest.fps));
    const i = Math.floor(x), k = x - i;
    return { x: rm[i][0] + (rm[i + 1][0] - rm[i][0]) * k, y: rm[i][1] + (rm[i + 1][1] - rm[i][1]) * k, z: rm[i][2] + (rm[i + 1][2] - rm[i][2]) * k };
  }

  startRoll(dir) {
    const c = this.clips.roll;
    this.state = 'roll';
    this.rollS = { t: 0, dir: dir.setY(0).normalize(), k: TUNING.rollDistance / c.rootMotion[c.rootMotion.length - 1][2], grounded: true };
    this.times.roll = 0;
    this.moves.land = null;
    this.events.push('roll');
    const p = this.position;
    this.sfxEvents.push({ type: 'roll', x: p.x, y: p.y, z: p.z });
  }

  startSlide(dir) {
    this.state = 'slide';
    this.slideS = { t: 0, dur: TUNING.slideDuration, v0: Math.max(this.spd, 3.2), dir: dir.setY(0).normalize(), grounded: true };
    this.times.slide_loop = 0;
    this.moves.land = null;
    this.events.push('slide');
    const p = this.position;
    this.sfxEvents.push({ type: 'slide', x: p.x, y: p.y, z: p.z });
  }

  startVault(barrier) {
    this.ledgeAhead = null;
    this.pushT = 0;
    this.prep = null;
    this.moves.startVault(barrier);
    this.state = 'vault';
    this.events.push('vault');
    const p = this.position;
    this.sfxEvents.push({ type: 'vault', x: p.x, y: barrier.top, z: p.z });
  }

  startSit(seat) {
    this.ledgeAhead = null;
    this.pushT = 0;
    this.prep = null;
    this.dancing = false;
    this.moves.startSit(seat);
    this.state = 'sit';
  }

  startStep(ledge) {
    const dir = ledge.stepDir;
    const start = this.position;
    const edgeDist = Math.max(0.05, ledge.edge.clone().sub(start).dot(dir));
    const yaw = Math.atan2(dir.x, dir.z);
    const t1 = 0.44 + ledge.height * 0.31;
    const t2 = 0.52 + ledge.height * 0.38;
    this.state = 'step';
    const s = this.stepS = {
      t: 0, t1, dur: t1 + t2, cycle: t2 * 2, phase0: this.phase, phase: this.phase,
      start, dir, yaw, ledge, edgeDist, a1: Math.max(0.04, edgeDist - 0.19),
      a2: edgeDist + STEP_EXIT, v0: Math.min(this.speed, 1.4),
    };
    this.walking.beginStep(s);
    s.dLead = ((s.lead === 'left' ? 0.035 : 0.535) - this.phase + 1) % 1;
    if (s.dLead > 0.78) s.dLead -= 1;
    this.ledgeAhead = null;
    this.events.push('step');
  }

  /** Root position `t` seconds into the step onto a ledge. */
  stepPath(t) {
    const s = this.stepS;
    let a, y;
    if (t < s.t1) {
      // she arrives, slowing down, while the leading foot is lifted onto the ledge
      const u = t / s.t1;
      a = s.a1 * u * u * (3 - 2 * u) + Math.min(2.5 * s.a1, s.v0 * s.t1) * u * (1 - u) ** 2;
    } else {
      const u = Math.min(1, (t - s.t1) / (s.dur - s.t1));
      a = s.a1 + (s.a2 - s.a1) * u * u * (2 - u);
    }
    y = s.ledge.height * smoothstep(s.t1 - 0.04, s.t1 + (s.dur - s.t1) * 0.8, t);
    return new THREE.Vector3().copy(s.start).addScaledVector(s.dir, a).setY(s.start.y + y);
  }

  /** Where the body will be `t` seconds from now (for choosing where a swinging foot lands). */
  predictRoot(t) {
    const p = this.avatar.root.position;
    const yaw = this.predictYaw(t), mid = (this.yaw + yaw) / 2;             // along the arc she is turning on
    return { x: p.x + Math.sin(mid) * this.speed * t, z: p.z + Math.cos(mid) * this.speed * t, yaw };
  }

  startClimb(ledge) {
    this.ledgeAhead = null;
    this.pushT = 0;
    this.prep = null;
    this.climbS = this.moves.startMantle(ledge);
    this.state = 'climb';
    this.vel.set(0, 0, 0); this.acc.set(0, 0, 0);
    this.spd = this.spdA = 0;
    this.debug.ledge = ledge;
    this.events.push('climb');
  }

  /** Blend weights of idle and the gait clips for a ground speed. */
  gaitWeights(v) {
    const w = { idle: 0 };
    const G = this.gaits;
    for (const g of G) w[g.name] = 0;
    if (v <= G[0].v) { w[G[0].name] = smoothstep(0.06, G[0].v * 0.8, v); w.idle = 1 - w[G[0].name]; return w; }
    for (let i = 0; i + 1 < G.length; i++) {
      if (v <= G[i + 1].v) { const k = (v - G[i].v) / (G[i + 1].v - G[i].v); w[G[i].name] = 1 - k; w[G[i + 1].name] = k; return w; }
    }
    w[G[G.length - 1].name] = 1;
    return w;
  }

  // ---------------------------------------------------------------- animation
  animate(dt) {
    const A = this.avatar, C = this.clips;
    if (!C) return;
    dt = Math.min(Math.max(dt, 0), 1 / 30);
    if (!Number.isFinite(this.speed)) this.speed = 0;
    if (!Number.isFinite(this.phase)) this.phase = 0;
    if (this.state === 'air' && !this.flightPose && this.airTime < 0.04) {
      // Leave the ground from the actual posed legs, including a pivot
      // or a shortened stride. Do not switch directly to an idle clip.
      const bones = ['hips', 'spine', 'chest', ...['left', 'right'].flatMap(side =>
        ['UpperLeg', 'LowerLeg', 'Foot', 'Toes', 'UpperArm', 'LowerArm', 'Hand'].map(n => side + n))];
      this.flightPose = {
        hips: A.bone('hips').position.clone(),
        floor: this.feetY, clearance: { left: 0, right: 0 },
        bones: bones.map(name => [A.bone(name), A.bone(name).quaternion.clone()]),
      };
    } else if (this.state !== 'air' || this.airTime > 0.24) {
      this.flightPose = null;
    }
    const want = {};
    for (const n of CLIPS) want[n] = 0;
    let fade = 8;

    // locomotion blend by ground speed (a step onto a ledge is taken at a walk, whatever the body's speed is)
    const stepping = this.state === 'step' || !!this.stepS?.finish;
    const v = stepping ? Math.max(this.speed, this.gaits[0].v) : this.speed;
    // turning on the spot is done with steps as well: the walk comes in with the rate of the turn
    // ... and when she has stopped with a foot left turned in or out, she puts it straight with one more step
    const idle = this.state === 'ground' && v < 0.3 && this.turnWant < 0.3;
    const askew = idle ? this.legs.restless() : null;
    this.squaring = idle && (!!askew || (this.squaring && !(this.feet.left.planted && this.feet.right.planted)));
    const turnRate = this.state === 'ground' ? Math.max(Math.abs(this.yawRate), this.turnWant, this.squaring ? 2.6 : 0) : 0;
    const motionSpeed = this.walking.active ? this.walking.speed : v;
    const loco = this.gaitWeights(stepping ? this.gaits[0].v : Math.max(motionSpeed, Math.min(turnRate * 0.6, this.gaits[0].v)));

    if (this.state === 'ground' || this.state === 'step') {
      Object.assign(want, loco);
      if (this.state === 'ground' && this.crouchW > 0.005) {
        const cw = this.crouchW;
        const moveW = smoothstep(0.06, TUNING.crouch * 0.85, Math.max(v, Math.min(turnRate * 0.45, TUNING.crouch)));
        for (const k of Object.keys(loco)) want[k] *= 1 - cw;
        want.crouch_idle = cw * (1 - moveW);
        want.crouch_walk = cw * moveW;
      } else if (this.state === 'ground' && this.dancing) {
        for (const k of Object.keys(loco)) want[k] = 0;
        want.dance = 1;
      }
    } else if (this.state === 'air') {
      // in the air the body is posed procedurally (see AIR); the base under it is her relaxed stance
      if (!this.jumped && this.airTime < 0.15) Object.assign(want, loco); else want.idle = 1;
      fade = 14;
    } else if (this.state === 'roll') {
      want.roll = 1; this.times.roll = Math.min(C.roll.duration - 0.01, this.rollS.t); fade = 20;
    } else if (this.state === 'slide') {
      want.slide_loop = 1; this.times.slide_loop = (this.slideS.t * 1.1) % C.slide_loop.duration; fade = 18;
    } else if (this.state === 'swim') {
      const sw = smoothstep(0.12, 1.1, this.speed);
      want.swim_idle = 1 - sw;
      want.swim_fwd = sw;
      fade = 10;
    } else if (this.state === 'vault') {
      const vault = this.moves.vault;
      const intoRun = smoothstep(0.58, 0.99, vault.t / vault.dur);
      const exit = this.gaitWeights(vault.exitSpeed);
      for (const g of this.gaits) want[g.name] = exit[g.name] * intoRun;
      want.idle = 1 - intoRun;
      fade = 16;
    } else if (this.state === 'climb' || this.state === 'sit') {
      want.idle = 1; fade = 14;            // posed by moves.js over her relaxed stance
    }

    // gait phase: all walk/run clips advance together, one stride of the blend per stride on the ground
    let stride = 0, wsum = 0;
    for (const g of this.gaits) { stride += loco[g.name] * g.stride; wsum += loco[g.name]; }
    stride = wsum > 1e-3 ? stride / wsum : this.gaits[0].stride;
    // Fade out before stairs or sharp braking. Keep the same phase clock
    // for the torso, the planned landing points and both support impulses.
    const effort = smoothstep(2.85, 4.6, this.state === 'vault' ? this.moves.vault.exitSpeed : v);
    const running = this.state === 'ground' && !this.tread && this.flatPath && !this.dancing && !this.carried;
    const level = 1 - smoothstep(0.015, 0.16, Math.abs(this.grade));
    const goalRun = running ? smoothstep(2, 2.75, v) * level * (1 - this.beamW) : 0;
    this.runWeight += (goalRun - this.runWeight) * damp(12, dt);
    const rw = this.state === 'ground' ? smoothstep(0.02, 0.98, this.runWeight)
      : this.state === 'vault' ? smoothstep(0.68, 1, this.moves.vault.t / this.moves.vault.dur) : 0;
    stride += (Math.max(2, v) * (0.68 - 0.08 * effort) - stride) * rw;
    // on stairs and slopes people take shorter steps: the stride shrinks (and the cadence rises) with the grade
    // ... and on a flight of stairs the step is as long as a tread is deep (or two treads at a run)
    let kGoal = this.state === 'ground' ? 1 / (1 + 1.5 * Math.abs(this.grade)) : 1;
    if (this.state === 'ground' && this.tread) {
      const step = stride / 2;
      let best = null;
      for (const n of [1, 2, 3]) { const k = (this.tread * n) / step; if (k >= 0.42 && k <= 1.12 && (best === null || Math.abs(k - kGoal) < Math.abs(best - kGoal))) best = k; }
      if (best !== null) kGoal = best;
    }
    this.strideN = (this.strideN ?? 1) + (kGoal - (this.strideN ?? 1)) * damp(5, dt);
    this.cycleTime = Math.max(stride * this.strideN, 0.2) / Math.max(v, 0.3);
    this.strideK = this.strideN;
    // turning takes steps of its own: a step for every 65 degrees or so, however slowly she moves. Then
    // the steps are as long as the ground she covers in that time (none at all when she turns on the spot)
    const cycTurn = this.state === 'ground' && turnRate > 0.3 ? clamp(2.3 / turnRate, 0.68, 1.4) : Infinity;
    if (cycTurn < this.cycleTime) { this.cycleTime = cycTurn; this.strideK = clamp((v * cycTurn) / stride, 0.02, this.strideN); }
    const walkCycle = Math.min(this.cycleTime, Math.max(0.72, 1.27 - 0.22 * this.speed), 1.21 / Math.max(0.1, this.speed));
    const wasWalking = this.walking.active;
    const walking = !stepping && this.walking.advance(dt, walkCycle);
    if (this.lastHip && wasWalking && !walking && !stepping && this.state === 'ground') {
      this.hipTransition = { ...this.lastHip, time: 0 };
    }
    if (walking || stepping || this.state !== 'ground') this.hipTransition = null;
    if (walking) {
      this.standing = false;
    } else if (stepping) { this.phase = (this.stepS.phase + 1) % 1; this.cycleTime = this.stepS.cycle; }       // the step sets the pace of the legs
    else if (this.state === 'ground' && v < 0.06 && this.weights.idle > 0.9) {
      // standing: the gait waits at the moment a foot is about to leave the ground, so that walking off
      // begins with a real step of that foot (alternating), not with a shuffle from somewhere mid-stride
      const t = this.legs.tables[this.gaits[0].name];
      if (!this.standing) { this.standing = true; this.startFoot = this.startFoot === 'right' ? 'left' : 'right'; }
      if (Math.abs(this.turnErr) > 0.4) this.startFoot = this.turnErr > 0 ? 'left' : 'right';     // the foot on the side she turns to steps first
      else if (askew) this.startFoot = askew;
      this.phase = (t[this.startFoot].off + 0.985) % 1;
    } else { this.standing = false; this.phase = (this.phase + dt / this.cycleTime) % 1; }
    if (this.state === 'vault') {
      const v = this.moves.vault;
      this.phase = (2 + (v.hs > 0 ? 0.535 : 0.035) - (v.dur - v.t) / 0.68) % 1;
    }
    this.times.idle = (this.times.idle + dt) % C.idle.duration;
    this.times.crouch_idle = (this.times.crouch_idle + dt) % C.crouch_idle.duration;
    this.times.dance = (this.times.dance + dt) % C.dance.duration;
    this.times.swim_idle = (this.times.swim_idle + dt) % C.swim_idle.duration;
    this.times.swim_fwd = (this.times.swim_fwd + dt * (0.75 + 0.55 * (this.speed / 1.5))) % C.swim_fwd.duration;

    // cross-fade and apply
    let sum = 0;
    for (const n of CLIPS) { this.weights[n] += (want[n] - this.weights[n]) * damp(fade, dt); sum += this.weights[n]; }
    for (const m of A.mixed) { m.node.quaternion.copy(m.q); m.node.position.copy(m.p); }
    let noFingers = 0;
    for (const n of CLIPS) {
      const c = C[n];
      c.action.setEffectiveWeight(this.weights[n] / sum);
      c.action.time = c.gait || n === 'crouch_walk' ? ((this.phase + (c.strikeL ?? 0)) % 1) * (c.duration - 1e-4) : this.times[n];
      if (c.fingers === false) noFingers += this.weights[n] / sum;
    }
    A.mixer.update(0);
    for (const m of A.mixed) { m.q.copy(m.node.quaternion); m.p.copy(m.node.position); }
    this.run = rw ? runningStride(this.phase, clamp(this.cycleTime, 0.54, 0.72), Math.max(v, 2), effort, TUNING.gravity, this.ankleH, rw) : null;
    const pelvis = A.bone('hips').position;
    pelvis.y -= this.legs.bounceCut(pelvis.y);
    if (this.run) {
      const neutral = A.vrm.humanoid.normalizedRestPose.hips.position[1];
      pelvis.y += (neutral - 0.046 - 0.008 * effort + this.run.dy - pelvis.y) * rw;
      pelvis.x *= 1 - 0.58 * rw;
      pelvis.z *= 1 - 0.7 * rw;
      // The keyed sprint has the chin tucked about 17 degrees below the horizon.
      const lookUp = rw * this.weights.sprint * 0.24;
      A.addBone('neck', torso(-lookUp * 0.4));
      A.addBone('head', torso(-lookUp * 0.6));
      // Shoulder leads the elbow. The forward hand comes in toward the
      // sternum and the returning elbow stays close to the jacket.
      for (const [side, sign] of [['left', 1], ['right', -1]]) {
        const drive = -sign * Math.cos(2 * Math.PI * (this.phase - 0.025));
        const pose = arm(side, { down: 1.35, fwd: -0.10 + 0.36 * effort + drive * (0.48 + 0.06 * effort),
          twist: -0.08 - drive * 0.18, bend: 1.52 + 0.23 * drive, ftwist: 0.22 });
        for (const [n, q] of Object.entries(pose)) A.blendBone(n, q, rw * (0.68 + 0.14 * effort));
      }
    }
    if (stepping) this.walking.stepPosture(this.stepS);
    else if (walking) this.walking.pose();
    else if (this.walking.fadeOut) this.walking.fade(dt);
    // body mocap has no finger data: relaxed hands for that share of the blend
    if (noFingers > 0.01) for (const f of this.fingerBones) f.node.quaternion.slerp(f.q, Math.min(1, noFingers));

    if (rw) for (const f of this.runFingers) f.node.quaternion.slerp(f.q, rw * 0.85);

    // the actors of the running takes lean far forward; she runs upright. The surplus is taken out
    // mostly at the pelvis (the thighs keep their direction; if that asks more extension of a hip than
    // it has, legs.js tips the pelvis back forward for that moment), the head keeps its gaze
    {
      const T = TUNING;
      const allowed = ((T.trunkLean[0] + T.trunkLean[1] * this.speed) * Math.PI) / 180;
      const goal = this.state === 'ground' || this.state === 'step' || this.state === 'air' ? Math.max(0, this.legs.trunkLean() - allowed) : 0;
      this.straighten += (goal - this.straighten) * damp(6, dt);
      const c = this.straighten;
      if (c > 1e-3) {
        const hipsQ = q1.copy(A.conv(torso(-c * 0.8)));
        A.bone('hips').quaternion.multiply(hipsQ);
        q2.copy(hipsQ).invert();
        A.bone('leftUpperLeg').quaternion.premultiply(q2); A.bone('rightUpperLeg').quaternion.premultiply(q2);
        A.addBone('spine', torso(-c * 0.15));
        A.addBone('chest', torso(-c * 0.1));
        A.addBone('neck', torso(c * 0.35));
        A.addBone('head', torso(c * 0.45));
      }
    }

    // jump: out of a run one knee leads, from standing both legs go together; she comes down with
    // the legs reaching for the ground. A long fall opens the arms, and just before the ground the
    // legs straighten under her (they must be there when she arrives, to give way then)
    const airGoal = this.state === 'air' && (this.jumped || this.airTime > 0.12) ? 1 : 0;
    this.airW += (airGoal - this.airW) * damp(airGoal ? 16 : 11, dt);
    if (this.airW > 0.005) {
      const { rise, fall } = AIR[this.lead];
      const up = smoothstep(-1.8, 1.8, this.vel.y);
      const off = this.jumped ? smoothstep(0.03, 0.2, this.airTime) : 1;       // 0 = still pushing off
      const hop = this.jumped ? this.hop : 1;
      const tuck = this.jumped ? clamp(1 - Math.abs(this.vel.y) / 2.2, 0, 1) : 0;
      const drop = smoothstep(3.0, 5.0, -this.vel.y);
      // how long until she lands
      let reach = this.moves.land ? 1 : 0;
      let contact = reach;
      if (this.vel.y < -1) {
        const p = A.root.position, hit = this.ray({ x: p.x, y: p.y + 0.3, z: p.z }, { x: 0, y: -1, z: 0 }, 3);
        if (hit) {
          const time = (hit.t - 0.3) / -this.vel.y;
          reach = 1 - smoothstep(0.1, 0.28, time);
          contact = 1 - smoothstep(0, 0.13, time);
        }
      }
      for (const n of Object.keys(rise)) {
        q1.copy(fall[n]).slerp(rise[n], up);
        if (hop > 0.01 && HOP.rise[n]) {
          q2.copy(HOP.fall[n]).slerp(HOP.rise[n], up);
          if (tuck > 0) q2.slerp(HOP.top[n], tuck * 0.8);
          q1.slerp(q2, hop);
        }
        if (drop > 0 && DROP[n]) q1.slerp(DROP[n], drop);
        if (reach > 0 && REACH[n]) q1.slerp(REACH[n], reach);
        if (contact && TOUCHDOWN[n]) q1.slerp(TOUCHDOWN[n], contact);
        if (off < 1 && PUSH[n]) q1.copy(q2.copy(PUSH[n]).slerp(q1, off));
        A.blendBone(n, q1, this.airW);
      }
    }
    // take-off: the pelvis sinks while the arms swing back, then the legs push her up and the arms come
    // forward - she is already rising when her feet leave the ground
    let prepGoal = 0, pushGoal = 0, sq = 0;
    if (this.prep) {
      const u = this.prep.t / this.prep.dur;
      prepGoal = u < 0.62 ? smoothstep(0, 0.5, u) : 1 - smoothstep(0.62, 0.95, u);
      pushGoal = smoothstep(0.62, 1, u);
      const push = clamp((u - 0.62) / 0.38, 0, 1);
      sq = -this.prep.depth * (smoothstep(0, 0.62, u) - smoothstep(0, 1, push))
        + TUNING.jumpSpeed * this.prep.dur * 0.38 * push * push * (push - 1);
    }
    this.prepW += (prepGoal - this.prepW) * damp(prepGoal > this.prepW ? 26 : 18, dt);
    this.pushW = (this.pushW ?? 0) + (pushGoal - (this.pushW ?? 0)) * damp(30, dt);
    this.prepSq = sq;
    this.crouch = this.pushW2 > 0.01 && this.pushHit ? -0.14 * this.pushW2 * clamp((0.92 - this.pushHit.topY) / 0.36, 0, 1) : 0;
    if (this.prepW > 0.005) for (const n of Object.keys(PREP)) A.blendBone(n, PREP[n], this.prepW * 0.9);
    if (this.pushW > 0.005 && this.state === 'ground') for (const n of Object.keys(PUSH)) if (!/Leg|Foot/.test(n)) A.blendBone(n, PUSH[n], this.pushW * 0.8);
    // landing: the legs give way under her, the trunk folds over the knees
    const landSq = this.state === 'ground' ? this.moves.landing(dt) : 0;
    this.squat = this.prepSq + landSq;
    this.squatPitch = this.squatBack = 0;
    if (landSq < -0.005) this.moves.squatPose(landSq);

    // secondary motion (follow-through) and inertial lean
    const loose = this.state === 'ground' || this.state === 'air' || this.state === 'step' ? 1 : 0;
    // a turn starts at the top: eyes and head first (see play.js / avatar.focus), then the shoulders,
    // the pelvis follows as the legs step it round. The trunk is wound up towards where she is going
    {
      const goal = this.state === 'ground' ? clamp(this.turnErr * 0.25 + this.yawRate * 0.03, -0.22, 0.22) : 0;
      [this.twist, this.twistV] = spring(this.twist, this.twistV, goal, 0.09, dt);
      if (Math.abs(this.twist) > 1e-3) {
        A.addBone('spine', torso(0, this.twist * 0.3, 0));
        A.addBone('chest', torso(0, this.twist * 0.35, 0));
        A.addBone('upperChest', torso(0, this.twist * 0.35, 0));
      }
    }
    for (const s of this.springs) s.update(dt, loose);
    if (Math.abs(this.lean.roll) + Math.abs(this.lean.pitch) > 1e-4) {
      A.addBone('hips', torso(this.lean.pitch * 0.25, 0, 0));
      A.addBone('spine', torso(this.lean.pitch * 0.45, 0, this.lean.roll * 0.2));
      A.addBone('chest', torso(this.lean.pitch * 0.3, 0, this.lean.roll * 0.15));
      A.addBone('head', torso(-this.lean.pitch * 0.5, this.yawRate * 0.02, -this.lean.roll * 0.8));   // the head stays level and looks into the turn
    }
    if (this.pushW2 > 0.005 && this.pushHit) {
      const pw = this.pushW2, lowK = clamp((0.95 - this.pushHit.topY) / 0.4, 0, 1);
      const leanP = 0.18 + 0.18 * lowK;
      A.addBone('spine', torso(leanP * 0.55 * pw, 0, 0));
      A.addBone('chest', torso(leanP * 0.45 * pw, 0, 0));
      A.addBone('head', torso(-leanP * 0.65 * pw, 0, 0));
    }
    // balance beam: arms open gently outwards with subtle counter-balance sway
    if (this.beamW > 0.01 && !this.carried) {
      const bw = this.beamW, sw = Math.sin(A.time * 2.8) * 0.06;
      for (const [sd, sgn] of [['left', 1], ['right', -1]]) {
        const pose = arm(sd, { down: 0.58 + sgn * sw, fwd: 0.14, yaw: 0.18, twist: 0.08, bend: 0.35 });
        for (const [n, q] of Object.entries(pose)) A.blendBone(n, q, bw * 0.68);
      }
    }
    // throwing follow-through
    if (this.throwAnim) {
      const u = this.throwAnim.t / this.throwAnim.dur;
      const tw = Math.sin(Math.PI * clamp(u, 0, 1)) * 0.85;
      for (const sd of ['left', 'right']) {
        const pose = arm(sd, { down: 0.72, fwd: 1.05, yaw: 0.15, twist: 0.1, bend: 0.25 });
        for (const [n, q] of Object.entries(pose)) A.blendBone(n, q, tw);
      }
    }

    if (this.flightPose) {
      const prior = 1 - smoothstep(0, 0.165, this.airTime);
      A.bone('hips').position.lerp(this.flightPose.hips, prior);
      for (const [bone, q] of this.flightPose.bones) bone.quaternion.slerp(q, prior);
    }
    A.root.updateMatrixWorld(true);
    if (loose && !this.carried) this.armClearance(dt);
    // feet are planted only while she stands on something; the moment she leaves the ground the legs
    // belong to the jump / roll / slide / vault / sit / swim / climb and the suspension state is forgotten
    if ((this.state === 'ground' && !this.dancing) || this.state === 'step') {
      this.ikW += (1 - this.ikW) * damp(18, dt);
      if (stepping) {
        this.walking.solveStep(this.stepS, dt);
        if (this.stepS.finish) this.stepS = null;
      } else if (walking) this.walking.solve(dt);
      else this.legs.update(dt, this.ikW);
    } else {
      this.ikW = 0;
      this.pelvis = this.pelvisV = this.reach = 0;
      this.legs.reset();
    }
    if (this.state === 'air' && !this.jumped && this.flightPose) {
      this.legs.clearEdge(this.flightPose, dt);
    }
    if (this.state === 'ground') {
      this.moves.squatHands();
      if (this.pushW2 > 0.01 && this.pushHit && !this.carried) this.pushHands();
    }
    if (this.carried) this.carryHands();
    if (this.state === 'climb') this.moves.mantlePose();
    if (this.state === 'vault') this.moves.vaultPose();
    if (this.state === 'sit') this.moves.sitPose();
    if (this.state === 'swim') {
      const sw = this.weights.swim_fwd ?? 0;
      // Swim_Fwd_Loop is already horizontal: keep legs submerged slightly below hips and lift head to look forward above water
      A.bone('hips').position.y += 0.14 * sw;
      A.addBone('hips', torso(-0.36 * sw, 0, 0));
      A.addBone('spine', torso(-0.08 * sw, 0, 0));
      A.addBone('chest', torso(-0.12 * sw, 0, 0));
      A.addBone('neck', torso(-0.26 * sw, 0, 0));
      A.addBone('head', torso(-0.32 * sw, 0, 0));
    }
    const height = A.bone('hips').getWorldPosition(v1).y;
    const vy = this.lastHip && dt > 0 ? (height - this.lastHip.height) / dt : 0;
    this.lastHip = { height, vy };
  }

  // Continue the last support's vertical velocity when control changes
  // on a tread or incline. The feet are solved after this adjustment.
  transferHeight(hips, dt) {
    const tr = this.hipTransition;
    if (!tr) return;
    tr.time += dt;
    const u = Math.min(tr.time / 0.17, 1);
    const y = hips.getWorldPosition(v1).y;
    hips.position.y += ((tr.height - y) * (1 + 2 * u) + tr.vy * tr.time) * (1 - u) ** 2;
    hips.updateWorldMatrix(false, true);
    if (u >= 1) this.hipTransition = null;
  }

  /** Two-hand IK grip matched to the exact 3D width/radius of the carried box or ball. */
  carryHands() {
    const A = this.avatar;
    const { item, t: ct } = this.carried;
    const w = smoothstep(0, 0.7, ct);
    const pos = item.body.translation();
    const fwd = new THREE.Vector3(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    const left = new THREE.Vector3(fwd.z, 0, -fwd.x);
    const halfW = item.width * 0.5 - 0.015;
    for (const side of ['left', 'right']) {
      const sgn = side === 'left' ? 1 : -1;
      const [upper, lower, hand] = [`${side}UpperArm`, `${side}LowerArm`, `${side}Hand`].map((n) => A.bone(n));
      const pt = new THREE.Vector3(
        pos.x + left.x * sgn * halfW - fwd.x * 0.02,
        pos.y - 0.02,
        pos.z + left.z * sgn * halfW - fwd.z * 0.02,
      );
      const elbow = new THREE.Vector3().copy(left).multiplyScalar(sgn * 0.42).addScaledVector(fwd, -0.55).addScaledVector(UP, -0.6);
      twoBoneIK(upper, lower, hand, pt, elbow, w, 1, v1.set(0, sgn, 0));
      // palms face inwards against the sides of the object, fingers pointing forward
      const backW = new THREE.Vector3().copy(left).multiplyScalar(sgn);
      const fingersW = new THREE.Vector3().copy(fwd).addScaledVector(UP, -0.15).normalize();
      const fl = new THREE.Vector3(this.v0sign * sgn, 0, 0), el = new THREE.Vector3().crossVectors(fl, UP);
      const m0 = new THREE.Matrix4().makeBasis(fl, UP, el).transpose();
      const m1 = new THREE.Matrix4().makeBasis(fingersW, backW, new THREE.Vector3().crossVectors(fingersW, backW));
      const wantQ = new THREE.Quaternion().setFromRotationMatrix(m1.multiply(m0));
      setWorldQuaternion(hand, hand.getWorldQuaternion(q1).slerp(wantQ, w));
    }
  }

  /** Hands braced against a dynamic crate or ball being pushed in front of her. */
  pushHands() {
    const A = this.avatar, pw = this.pushW2;
    const fwd = new THREE.Vector3(Math.sin(this.yaw), 0, Math.cos(this.yaw));
    const left = new THREE.Vector3(fwd.z, 0, -fwd.x);
    const reach = clamp(this.pushHit.dist - 0.015, 0.24, 0.5);
    const root = A.root.position;
    const backW = fwd.clone().negate();
    for (const side of ['left', 'right']) {
      const sgn = side === 'left' ? 1 : -1;
      const [upper, lower, hand] = [`${side}UpperArm`, `${side}LowerArm`, `${side}Hand`].map((n) => A.bone(n));
      const sh = v3.setFromMatrixPosition(upper.matrixWorld);
      const maxArm = this.moves.arm * 0.975;
      const dx = root.x + fwd.x * reach + left.x * sgn * 0.16 - sh.x;
      const dz = root.z + fwd.z * reach + left.z * sgn * 0.16 - sh.z;
      const horiz = Math.hypot(dx, dz);
      const minY = horiz < maxArm ? sh.y - Math.sqrt(maxArm * maxArm - horiz * horiz) : sh.y - 0.05;
      const contactY = clamp(root.y + this.pushHit.h, minY, sh.y - 0.04);
      let pt = new THREE.Vector3(
        root.x + fwd.x * reach + left.x * sgn * 0.16,
        contactY,
        root.z + fwd.z * reach + left.z * sgn * 0.16,
      );
      const d = sh.distanceTo(pt), max = this.moves.arm * 0.98;
      if (d > max) pt = sh.clone().addScaledVector(pt.sub(sh), max / d);
      const elbow = new THREE.Vector3().copy(left).multiplyScalar(sgn * 0.45).addScaledVector(fwd, -0.6).addScaledVector(UP, -0.55);
      twoBoneIK(upper, lower, hand, pt, elbow, pw * 0.88, 1, v1.set(0, sgn, 0));
      // palm flat against the vertical crate face, fingers pointing upwards and slightly inwards
      const fingersW = new THREE.Vector3().copy(UP).addScaledVector(left, -sgn * 0.18);
      fingersW.addScaledVector(backW, -fingersW.dot(backW)).normalize();
      const fl = new THREE.Vector3(this.v0sign * sgn, 0, 0), el = new THREE.Vector3().crossVectors(fl, UP);
      const m0 = new THREE.Matrix4().makeBasis(fl, UP, el).transpose();
      const m1 = new THREE.Matrix4().makeBasis(fingersW, backW, new THREE.Vector3().crossVectors(fingersW, backW));
      const wantQ = new THREE.Quaternion().setFromRotationMatrix(m1.multiply(m0));
      setWorldQuaternion(hand, hand.getWorldQuaternion(q1).slerp(wantQ, pw * 0.88));
    }
  }

  /**
   * Arms may not pass through the body. The actor the gaits were captured from is built differently
   * (her hips are wider than her shoulders), so the hanging arms would swing through the hips and the
   * jacket. Wrist, knuckles and forearm are tested against the measured cross-section of the clothed
   * body; an arm that gets inside is swung outwards by IK just far enough to clear it.
   */
  armClearance(dt) {
    const A = this.avatar;
    const hips = A.bone('hips');
    const hipsY = A.vrm.humanoid.normalizedRestPose.hips.position[1];
    const hq = hips.getWorldQuaternion(new THREE.Quaternion());
    for (const side of ['left', 'right']) {
      const sgn = side === 'left' ? 1 : -1;
      const [upper, lower, hand, knuckle] = [`${side}UpperArm`, `${side}LowerArm`, `${side}Hand`, `${side}MiddleProximal`].map((n) => A.bone(n));
      const w = new THREE.Vector3().setFromMatrixPosition(hand.matrixWorld);
      const e = v2.setFromMatrixPosition(lower.matrixWorld);
      const k = knuckle ? v3.setFromMatrixPosition(knuckle.matrixWorld) : w;
      let push = 0;
      // [point, radius of the limb there, how much the wrist has to move to move this point by 1]
      for (const [p, r, lever] of [[w, 0.03, 1], [k, 0.02, 0.9], [v1.copy(w).lerp(k, 0.5), 0.026, 0.95], [new THREE.Vector3().copy(w).lerp(e, 0.45), 0.036, 1.3]]) {
        const l = hips.worldToLocal(p.clone());
        const body = bodyAt(l.y + hipsY);
        if (!body) continue;
        const x = l.x * this.v0sign * sgn;                              // outwards from the midline
        const zz = (l.z * this.v0sign - body[2]) / (body[1] + r + ARM_GAP);
        if (Math.abs(zz) >= 1) continue;
        const need = (body[0] + r + ARM_GAP) * Math.sqrt(1 - zz * zz);
        if (x < need) push = Math.max(push, (need - x) * lever);
      }
      // (taken at once, given back quickly too: an arm that stays out after it has passed the hip looks spread)
      push = Math.min(push, 0.16);
      this.armPush[side] += (push - this.armPush[side]) * damp(push > this.armPush[side] ? 32 : 22, dt);
      if (this.armPush[side] < 0.002) continue;
      const out = v1.set(this.v0sign * sgn, 0, 0).applyQuaternion(hq);
      const target = w.clone().addScaledVector(out, this.armPush[side]);
      const handQ = hand.getWorldQuaternion(new THREE.Quaternion());
      const elbow = v3.set(this.v0sign * sgn * 0.35, -0.3, -this.v0sign).applyQuaternion(hq);      // elbows point back and a little out
      twoBoneIK(upper, lower, hand, target, elbow, 1, 0);
      setWorldQuaternion(hand, handQ);
    }
  }
}

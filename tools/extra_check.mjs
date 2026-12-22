// Headless verification of playground mechanics, including facial expressions and gaze.
// - One-handed parkour speed-vaults over 0.78 m & 0.94 m barriers
// - Height-adaptive sitting & standing up on the 0.50 m bench
// - Picking up, two-hand 3D-width IK carrying, and ballistic throwing of dynamic objects
// - Narrow 24 cm balance beam locomotion (narrowed stance + balance arms)
// - Zero-slip kinematic moving platform ferry
// - Shallow wading, deep-water buoyant swimming, and climbing back out of the sunken pool
// - Low-gate power-slide under 1.14 m clearance & two-hand dynamic crate pushing

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { LOCAL } from './node_env.mjs';
import RAPIER from '@dimforge/rapier3d-compat';

const THREE = await import('three');
const { Avatar } = await import('../src/avatar.js');
const { Character } = await import('../src/game/character.js');
const { buildWorld } = await import('../src/game/world.js');
const { PlaygroundFX } = await import('../src/game/fx.js');

const DT = 1 / 60;

await RAPIER.init();
const world = buildWorld(RAPIER, false);
const avatar = new Avatar();
await avatar.load(LOCAL + 'models/rizzi.vrm');
const scene = new THREE.Scene();
scene.add(avatar.root);
const ch = new Character(avatar, world, RAPIER);
await ch.load(LOCAL + 'animations/');
const fx = new PlaygroundFX();
scene.add(fx.group);
const H = avatar.vrm.humanoid;

const dumpPath = process.argv[2] || null;
const dump = dumpPath ? { frames: {} } : null;
const rawBones = [];
let faceMesh = null;
if (dump) {
  avatar.vrm.scene.traverse((o) => {
    if (o.isBone) rawBones.push(o);
    if (!faceMesh && o.morphTargetInfluences && /Face/.test(o.name + (o.parent?.name ?? ''))) faceMesh = o;
  });
}
const flip = new THREE.Matrix4().makeRotationY(Math.PI);
const snap = () => {
  scene.updateMatrixWorld(true);
  const out = {};
  for (const b of rawBones) out[b.name] = flip.clone().multiply(b.matrixWorld).transpose().toArray().map((x) => +x.toFixed(5));
  return { bones: out, morphs: faceMesh ? Array.from(faceMesh.morphTargetInfluences).map((x) => +x.toFixed(3)) : [], yaw: ch.yaw };
};
if (dump) {
  const keepP = avatar.root.position.clone(), keepR = avatar.root.rotation.clone();
  avatar.root.position.set(0, 0, 0); avatar.root.rotation.set(0, 0, 0);
  H.resetNormalizedPose(); H.update();
  dump.rest = snap();
  avatar.root.position.copy(keepP); avatar.root.rotation.copy(keepR);
}

const bonePos = (name) => {
  scene.updateMatrixWorld(true);
  return H.getRawBoneNode(name).getWorldPosition(new THREE.Vector3());
};

const stepSim = (sec, fn = null) => {
  const n = Math.round(sec / DT);
  for (let i = 0; i < n; i++) {
    if (fn) fn(i * DT, i);
    ch.step(DT);
    avatar.update(DT);
    for (const ev of ch.sfxEvents) fx.emit(ev, ch);
    ch.sfxEvents.length = 0;
    fx.update(DT, ch);
    scene.updateMatrixWorld(true);
    const p = ch.position;
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z), 'character position finite');
  }
};

// --- 1. Facial expressions, gaze limits and reflex blink on the playable rig ---
{
  const eyeRestL = H.getRawBoneNode('leftEye').quaternion.clone();
  const eyeRestR = H.getRawBoneNode('rightEye').quaternion.clone();
  const headRest = H.getRawBoneNode('head').quaternion.clone();
  avatar.glance.next = Infinity;
  for (const name of ['Grin', 'Warm', 'Focus', 'Smile']) {
    avatar.expression = name;
    stepSim(0.4);
    assert.ok(avatar.vrm.expressionManager.getValue(name) > 0.95, name + ' applied');
  }

  // Ocular comfort cone & anti-owl-neck test (extreme side and rear focus targets)
  let maxEyeDeg = 0, maxHeadDeg = 0;
  for (const target of [
    new THREE.Vector3(4.0, 1.35, 0.2),
    new THREE.Vector3(-4.0, 1.35, 0.2),
    new THREE.Vector3(0.2, 2.8, 0.5),
    new THREE.Vector3(0.0, 1.35, -3.0), // behind her!
  ]) {
    avatar.focus.copy(target);
    for (let i = 0; i < 90; i++) {
      stepSim(DT);
      const eL = H.getRawBoneNode('leftEye').quaternion.angleTo(eyeRestL) * (180 / Math.PI);
      const eR = H.getRawBoneNode('rightEye').quaternion.angleTo(eyeRestR) * (180 / Math.PI);
      const hd = H.getRawBoneNode('head').quaternion.angleTo(headRest) * (180 / Math.PI);
      maxEyeDeg = Math.max(maxEyeDeg, eL, eR);
      maxHeadDeg = Math.max(maxHeadDeg, hd);
    }
  }
  console.log(`gaze limits            max eye angle ${maxEyeDeg.toFixed(1)} deg (<= 20), max head angle ${maxHeadDeg.toFixed(1)} deg (<= 42)`);
  assert.ok(maxEyeDeg <= 20.5, `eye rotation ${maxEyeDeg} exceeded comfortable sclera cone`);
  assert.ok(maxHeadDeg <= 42.0, `head rotation ${maxHeadDeg} exceeded comfortable neck cone`);

  // Reflexive gaze-shift micro-blink on sharp target jump
  avatar.expression = 'Smile';
  avatar.focus.set(-1.5, 1.35, 1.8);
  stepSim(0.8);
  avatar.blink.next = avatar.time + 20; // suppress random timer blink
  avatar.blink.t = -1;
  avatar.blink.lastAt = -10;
  avatar.focus.set(1.6, 1.35, 1.8); // > 50 deg sudden gaze jump
  let sawReflexBlink = false;
  for (let i = 0; i < 20; i++) {
    stepSim(DT);
    if (avatar.blink.t >= 0) sawReflexBlink = true;
  }
  assert.ok(sawReflexBlink, 'sudden large gaze shift triggers reflexive micro-blink');

  console.log('expressions and reflex blink OK');
  avatar.focus.set(0, 1.4, 3);
  avatar.glance.next = avatar.time + 5;
}

// --- 2A. Parkour speed-vault over 0.78 m and 0.94 m barriers ---
{
  ch.teleport(-6.5, 0, 8.0, 0);
  let vaults = 0, wasVault = false;
  let maxPlantSlip = 0, lastHand = null, minExitSpd = Infinity, minLegClear = Infinity;
  stepSim(4.2, () => {
    ch.input.move.set(0, 0, 1);
    ch.input.sprint = false;
    if (ch.state === 'vault' && !wasVault) { vaults++; lastHand = null; }
    if (wasVault && ch.state === 'ground') minExitSpd = Math.min(minExitSpd, ch.speed);
    wasVault = ch.state === 'vault';
    if (ch.state === 'vault' && ch.moves.vault) {
      const v = ch.moves.vault;
      const u = v.t / v.dur;
      if (u > 0.20 && u < 0.52) {
        if (dump && vaults === 1 && !dump.frames.vault && u >= 0.36) dump.frames.vault = snap();
        const hp = bonePos(`${v.handSide}Hand`);
        if (lastHand) maxPlantSlip = Math.max(maxPlantSlip, Math.hypot(hp.x - lastHand.x, hp.z - lastHand.z));
        lastHand = hp;
      } else lastHand = null;
      // check leg clearance whenever either foot/knee is horizontally over the barrier box
      const barZ = vaults === 1 ? 10.6 : 14.4;
      const barTop = vaults === 1 ? 0.78 : 0.94;
      for (const bn of ['leftFoot', 'rightFoot', 'leftLowerLeg', 'rightLowerLeg']) {
        const bp = bonePos(bn);
        if (Math.abs(bp.z - barZ) < 0.16) minLegClear = Math.min(minLegClear, bp.y - barTop);
      }
      // A high ankle can still leave the toe of a pointed boot inside the rail.
      for (const side of ['left', 'right']) {
        const toe = avatar.bone(side + 'Toes');
        const tip = toe.localToWorld(new THREE.Vector3(0, -0.039, ch.v0sign * 0.046));
        if (Math.abs(tip.z - barZ) < 0.16) minLegClear = Math.min(minLegClear, tip.y - barTop);
      }
    }
  });
  console.log(`parkour speed-vault    vaulted ${vaults} barriers, z=${ch.position.z.toFixed(2)} m, hand slip ${(maxPlantSlip * 100).toFixed(2)} cm, leg clearance +${(minLegClear * 100).toFixed(1)} cm, exit speed ${minExitSpd.toFixed(2)} m/s`);
  assert.equal(vaults, 2, 'vaulted both 0.78 m and 0.94 m parkour barriers');
  assert.ok(ch.position.z > 16.0, 'cleared second barrier with momentum');
  assert.ok(maxPlantSlip < 0.025, `vault planted hand slipped too much: ${maxPlantSlip}`);
  assert.ok(minLegClear > 0.08, `vault legs clipped into barrier top: clearance=${minLegClear}`);
  assert.ok(minExitSpd > 2.1, `vault lost momentum: ${minExitSpd}`);
}

// --- 2B. Height-adaptive sitting & standing up on 0.50 m bench ---
{
  ch.teleport(-3.7, 0, 9.88, 0); // facing +Z towards bench at z = 10.6 (front face z = 10.29)
  ch.input.move.set(0, 0, 0);
  stepSim(0.25);
  assert.equal(ch.contextAction(), 'сесть', 'contextAction detects bench');
  ch.input.interact = true;
  stepSim(0.9);
  assert.equal(ch.state, 'sit', 'entered sit state');
  if (dump) dump.frames.sit = snap();
  const hips = bonePos('hips');
  const lFoot = bonePos('leftFoot'), rFoot = bonePos('rightFoot');
  const lHand = bonePos('leftHand'), rHand = bonePos('rightHand');
  console.log(`bench sitting IK       hips y=${hips.y.toFixed(2)} m, feet y=[${lFoot.y.toFixed(2)}, ${rFoot.y.toFixed(2)}], hands y=[${lHand.y.toFixed(2)}, ${rHand.y.toFixed(2)}]`);
  assert.ok(hips.y > 0.46 && hips.y < 0.66, `hips height unnatural on 0.50 m bench: ${hips.y}`);
  assert.ok(lFoot.y < 0.14 && rFoot.y < 0.14, 'both feet planted near floor while seated');
  assert.ok(Math.abs(lHand.y - 0.53) < 0.10 && Math.abs(rHand.y - 0.53) < 0.10, 'hands rest on bench beside hips');
  assert.equal(ch.contextAction(), 'встать', 'contextAction shows stand up while seated');
  ch.input.move.set(0, 0, -1);
  stepSim(0.8);
  ch.input.move.set(0, 0, 0);
  assert.equal(ch.state, 'ground', 'stood smoothly back up on movement input');
}

// --- 2C. Pick up, carry with 3D-width two-hand IK & ballistic throw ---
{
  // Dynamic 0.42 m box is at (-4.2, 0.21, 9.1)
  ch.teleport(-4.2, 0, 8.32, 0);
  stepSim(0.2);
  assert.equal(ch.contextAction(), 'взять', 'contextAction detects dynamic box');
  const item = ch.findPickup();
  assert.ok(item, 'pickup item found');
  ch.input.interact = true;
  stepSim(0.7, () => ch.input.move.set(0, 0, -0.6)); // walk backward/turn or carry
  ch.input.move.set(0, 0, 0);
  stepSim(0.25);
  assert.ok(ch.carried, 'carrying dynamic box');
  if (dump) dump.frames.carry = snap();
  assert.equal(ch.contextAction(), 'бросить', 'contextAction switches to throw');
  const boxT = item.body.translation();
  const lH = bonePos('leftHand'), rH = bonePos('rightHand');
  const handSpan = lH.distanceTo(rH);
  console.log(`carry & throw IK       box width ${item.width.toFixed(2)} m, hand span ${handSpan.toFixed(2)} m, hands->box ${((lH.x + rH.x) / 2 - boxT.x).toFixed(2)} m`);
  assert.ok(Math.abs(handSpan - item.width) < 0.14, `hands should grip box sides: span=${handSpan}, width=${item.width}`);
  const releaseFrom = new THREE.Vector3(boxT.x, boxT.y, boxT.z);
  ch.input.interact = true; // throw!
  stepSim(1.3);
  assert.equal(ch.carried, null, 'released box on throw');
  const landedT = item.body.translation();
  const throwDist = Math.hypot(landedT.x - releaseFrom.x, landedT.z - releaseFrom.z);
  console.log(`ballistic throw        traveled ${throwDist.toFixed(2)} m, landed y=${landedT.y.toFixed(2)} m`);
  assert.ok(throwDist > 2.4, `throw traveled too short: ${throwDist}`);
}

// --- 2D. Narrow 24 cm balance beam ---
{
  ch.teleport(-10.5, 0.52, 10.3, 0);
  let maxBeamW = 0, minHandSpread = Infinity, maxFootSpread = 0;
  stepSim(5.2, () => {
    if (ch.position.z < 15.6) ch.input.move.set(0, 0, 1);
    else ch.input.move.set(0, 0, 0);
    if (ch.position.z > 11.6 && ch.position.z < 14.4) {
      maxBeamW = Math.max(maxBeamW, ch.beamW);
      if (ch.beamW > 0.7) {
        if (dump && !dump.frames.beam && ch.position.z > 12.6) dump.frames.beam = snap();
        const lF = bonePos('leftFoot'), rF = bonePos('rightFoot');
        const lH = bonePos('leftHand'), rH = bonePos('rightHand');
        maxFootSpread = Math.max(maxFootSpread, Math.abs(lF.x - rF.x));
        minHandSpread = Math.min(minHandSpread, Math.abs(lH.x - rH.x));
      }
    }
  });
  ch.input.move.set(0, 0, 0);
  console.log(`balance beam (24 cm)   reached z=${ch.position.z.toFixed(2)} m, y=${ch.feetY.toFixed(2)} m, beamW=${maxBeamW.toFixed(2)}, foot spread ${(maxFootSpread * 100).toFixed(1)} cm, arm spread ${(minHandSpread * 100).toFixed(1)} cm`);
  assert.ok(maxBeamW > 0.8, 'detected narrow balance beam');
  assert.ok(ch.position.z > 15.2 && ch.feetY >= 0.48, 'crossed entire 4 m balance beam without falling');
  assert.ok(maxFootSpread < 0.16, `feet too wide on 24 cm beam: ${maxFootSpread}`);
  assert.ok(minHandSpread > 0.42, `balance arms did not spread out: ${minHandSpread}`);
}

// --- 2E. Zero-slip kinematic moving platform ferry ---
{
  const plat = world.platforms[0];
  ch.teleport(plat.pos.x, plat.pos.y + 0.11, plat.pos.z, 0);
  ch.input.move.set(0, 0, 0);
  stepSim(0.4); // settle on platform
  const p0 = { ...plat.pos };
  let maxRelSpd = 0, maxFootRelDrift = 0;
  let prevRelL = null;
  stepSim(2.8, () => {
    maxRelSpd = Math.max(maxRelSpd, ch.speed);
    const lF = bonePos('leftFoot');
    const rel = { x: lF.x - plat.pos.x, y: lF.y - plat.pos.y, z: lF.z - plat.pos.z };
    if (prevRelL && ch.feet.left.planted) {
      const drift = Math.hypot(rel.x - prevRelL.x, rel.z - prevRelL.z) / DT;
      maxFootRelDrift = Math.max(maxFootRelDrift, drift);
    }
    prevRelL = rel;
  });
  const platTravel = Math.hypot(plat.pos.x - p0.x, plat.pos.y - p0.y, plat.pos.z - p0.z);
  const heroOffset = Math.hypot(ch.position.x - plat.pos.x, ch.position.z - plat.pos.z);
  console.log(`moving platform ferry  platform moved ${platTravel.toFixed(2)} m, hero offset ${(heroOffset * 100).toFixed(1)} cm, rel speed ${maxRelSpd.toFixed(3)} m/s, foot slip ${(maxFootRelDrift * 100).toFixed(2)} cm/s`);
  assert.ok(platTravel > 1.2, 'platform actually moved during test');
  assert.ok(heroOffset < 0.20, 'hero rode the moving platform without drifting off');
  assert.ok(maxRelSpd < 0.08, `hero falsely thought she was running while riding platform: ${maxRelSpd}`);
  assert.ok(maxFootRelDrift < 0.02, `planted foot slipped on moving platform: ${maxFootRelDrift} m/s`);
}

// --- 2F. Sunken water pool: wading -> deep swimming -> climbing out ---
{
  ch.teleport(-15.0, 0, -8.2, Math.PI);
  let sawSwim = false, minHeadAboveWater = Infinity, maxFootAboveWater = -Infinity;
  stepSim(4.6, () => {
    ch.input.move.set(0, 0, -1); // walk down north steps into deep end
    if (ch.state === 'swim') {
      sawSwim = true;
      if (dump && !dump.frames.swim && (ch.weights.swim_fwd ?? 0) > 0.85) dump.frames.swim = snap();
      const wy = world.waterAt(ch.position.x, ch.position.z);
      const headY = bonePos('head').y;
      minHeadAboveWater = Math.min(minHeadAboveWater, headY - wy);
      if ((ch.weights.swim_fwd ?? 0) > 0.7) {
        maxFootAboveWater = Math.max(maxFootAboveWater, bonePos('leftFoot').y - wy, bonePos('rightFoot').y - wy);
      }
    }
  });
  assert.ok(sawSwim && ch.state === 'swim', 'transitioned into buoyant swimming in deep end');
  assert.ok(minHeadAboveWater > 0.08, `head dipped too low while swimming: ${minHeadAboveWater}`);
  assert.ok(maxFootAboveWater < 0.04, `feet stuck up out of water while swimming: ${maxFootAboveWater}`);
  // Now swim back north (+Z) up the steps onto dry ground!
  stepSim(5.0, () => {
    ch.input.move.set(0, 0, 1);
  });
  ch.input.move.set(0, 0, 0);
  console.log(`water pool & swimming  head ${minHeadAboveWater.toFixed(2)} m above water, exited to state=${ch.state} at z=${ch.position.z.toFixed(2)} m, y=${ch.feetY.toFixed(2)} m`);
  assert.equal(ch.state, 'ground', 'exited swimming cleanly back onto pool steps');
  assert.ok(ch.position.z > -9.5, 'walked back up to shallow steps / deck');
}

// --- 2G. Low-gate power-slide (1.14 m clearance) & hands-on dynamic crate pushing ---
{
  ch.teleport(-8.2, 0, -2.2, Math.PI);
  let triggered = false, maxGateHeadY = 0;
  stepSim(2.2, () => {
    ch.input.move.set(0, 0, -1);
    ch.input.sprint = true;
    if (!triggered && ch.position.z < -3.9 && ch.speed > 2.5) {
      ch.input.slide = true;
      triggered = true;
    }
    if (Math.abs(ch.position.z - (-5.0)) < 0.35) {
      maxGateHeadY = Math.max(maxGateHeadY, bonePos('head').y);
    }
  });
  ch.input.move.set(0, 0, 0);
  ch.input.sprint = false;
  console.log(`low-gate power-slide   passed gate to z=${ch.position.z.toFixed(2)} m, head under beam=${maxGateHeadY.toFixed(2)} m (< 1.14 m)`);
  assert.ok(triggered && ch.position.z < -5.8, 'slid completely underneath 1.14 m low gate');
  assert.ok(maxGateHeadY > 0.3 && maxGateHeadY < 1.13, `head height under gate invalid: ${maxGateHeadY}`);

  // Push 12 kg crate at (2.6, 0.3, 1.4)
  const crate = world.dynamic[0];
  const c0 = crate.body.translation().z;
  ch.teleport(2.6, 0, 0.55, 0);
  let maxPushW = 0, maxPushFootY = 0;
  stepSim(2.0, () => {
    ch.input.move.set(0, 0, 1);
    maxPushW = Math.max(maxPushW, ch.pushW2);
    if (ch.pushW2 > 0.5) {
      maxPushFootY = Math.max(maxPushFootY, bonePos('leftFoot').y, bonePos('rightFoot').y);
    }
    if (dump && !dump.frames.push && ch.pushW2 > 0.9) dump.frames.push = snap();
  });
  ch.input.move.set(0, 0, 0);
  const crateMoved = crate.body.translation().z - c0;
  console.log(`hands-on crate push    pushW=${maxPushW.toFixed(2)}, crate moved +${crateMoved.toFixed(2)} m, max foot y=${maxPushFootY.toFixed(2)} m`);
  assert.ok(maxPushW > 0.85 && crateMoved > 0.35, 'hands-on IK pushed 12 kg crate forward');
  assert.ok(maxPushFootY < 0.25, `foot tried to climb onto pushed crate: ${maxPushFootY}`);
}

if (dump) {
  const boxMat = (p, q, s) => flip.clone().multiply(new THREE.Matrix4().compose(new THREE.Vector3(...p), new THREE.Quaternion(...q), new THREE.Vector3(...s))).transpose().toArray().map((x) => +x.toFixed(4));
  const worldBoxes = world.desc.boxes.filter((b) => !b.floor && !b.dynamic).map((b) => boxMat(b.p, b.q ?? [0, 0, 0, 1], b.s));
  fs.writeFileSync(dumpPath, JSON.stringify({ rest: dump.rest, world: worldBoxes, ...dump.frames }));
  console.log('dumped frames:', Object.keys(dump.frames).join(' '));
}
console.log('EXTRA CHECKS ALL OK');

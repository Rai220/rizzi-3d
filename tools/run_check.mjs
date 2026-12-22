// Level running on the playable VRM. Sample raw bones after IK, including
// frames between footsteps. No rendered frame or audio device is required.
import assert from 'node:assert/strict';
import { LOCAL } from './node_env.mjs';
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { Avatar } from '../src/avatar.js';
import { Character, TUNING } from '../src/game/character.js';
import { buildWorld } from '../src/game/world.js';
import { rise } from '../src/game/running.js';

const g = TUNING.gravity;
for (const [step, contact] of [[0.34, 0.186], [0.30, 0.123]]) {
  const y = t => rise((t + step) % step, step, contact, g);
  const h = 1e-5;
  for (const t of [0, contact]) {
    const velocity = (y(t + h) - y(t - h)) / (2 * h);
    assert.ok(Math.abs(velocity - (t ? 1 : -1) * g * (step - contact) / 2) < 1e-5);
    assert.ok(Math.abs((y(t + h) + y(t - h) - 2 * y(t)) / (h * h) + g) < 0.01);
  }
}
await RAPIER.init();
const avatar = new Avatar();
await avatar.load(LOCAL + 'models/rizzi.vrm');
const ch = new Character(avatar, buildWorld(RAPIER, false), RAPIER);
await ch.load(LOCAL + 'animations/');
avatar.glance.next = Infinity;
const bone = name => avatar.vrm.humanoid.getRawBoneNode(name);
const point = name => bone(name).getWorldPosition(new THREE.Vector3());
for (const sprint of [false, true]) for (const hz of [30, 60, 120]) {
  ch.teleport(0, 0, 32, Math.PI / 2);
  ch.input.move.set(1, 0, 0);
  ch.input.sprint = sprint;
  const hits = [], heights = [], pitch = [];
  let maxDrift = 0, maxGap = 0, flights = 0, freeFrames = 0;
  const locks = {};
  for (let i = 0; i < 5 * hz; i++) {
    ch.step(1 / hz);
    avatar.focus.set(35, 1.35, 32);
    avatar.update(1 / hz);
    const events = ch.sfxEvents.splice(0);
    if (i < 2 * hz) continue;
    assert.ok(ch.run?.weight === 1, 'level run expected after warmup');
    const y = point('hips').y;
    heights.push(y);
    const facing = new THREE.Vector3(0, 0, ch.v0sign).applyQuaternion(avatar.bone('head').getWorldQuaternion(new THREE.Quaternion()));
    pitch.push(Math.asin(facing.y) * 180 / Math.PI);
    // Three consecutive samples strictly inside the same flight. Check
    // acceleration on the actual rig, independently of the rise function.
    const free = (ch.phase - ch.run.strike + 1) % 0.5 > ch.run.duration;
    freeFrames = free ? freeFrames + 1 : 0;
    if (freeFrames >= 3) {
      const ay = (y - 2 * heights.at(-2) + heights.at(-3)) * hz * hz;
      assert.ok(Math.abs(ay + g) < 0.1, `flight acceleration ${ay} at ${hz} Hz`);
      flights++;
    }
    for (const ev of events) if (ev.type === 'step') hits.push({ side: ev.side, i });
    for (const side of ['left', 'right']) {
      if (!ch.feet[side].planted) { locks[side] = null; continue; }
      const p = point(side + 'Foot');
      maxGap = Math.max(maxGap, Math.abs(p.y - ch.ankleH));
      p.y = 0;
      locks[side] ??= p;
      maxDrift = Math.max(maxDrift, locks[side].distanceTo(p));
    }
  }
  const bounce = Math.max(...heights) - Math.min(...heights);
  console.log(`${sprint ? 'sprint' : 'jog'} ${hz} Hz: ${hits.length} steps, pelvis travel ${(bounce * 100).toFixed(2)} cm, flat foot gap ${(maxGap * 1000).toFixed(2)} mm`);
  assert.ok(flights > 10 && maxGap < 0.01);
  assert.ok(Math.min(...pitch) > -12 && Math.max(...pitch) < 10);
  assert.ok(hits.length >= 8 && hits.length <= 11);
  for (let i = 1; i < hits.length; i++) {
    assert.notEqual(hits[i].side, hits[i - 1].side);
    assert.ok(Math.abs((hits[i].i - hits[i - 1].i) / hz - ch.cycleTime / 2) < 1.01 / hz);
  }
  assert.ok(maxDrift < 0.002 && bounce > 0.04 && bounce < 0.1);
}

// End-to-end gait checks on the rendered skeleton and on the skinned boots.
// The measurements of contact below never consult the controller's locks.
import assert from 'node:assert/strict';
import { LOCAL } from './node_env.mjs';
import RAPIER from '@dimforge/rapier3d-compat';
import { Vector3 } from 'three';
import { Avatar } from '../src/avatar.js';
import { Character } from '../src/game/character.js';
import { buildWorld } from '../src/game/world.js';

await RAPIER.init();
const avatar = new Avatar();
await avatar.load(LOCAL + 'models/rizzi.vrm');
const world = buildWorld(RAPIER, false);
const ch = new Character(avatar, world, RAPIER);
await ch.load(LOCAL + 'animations/');
const sides = ['left', 'right'];
const H = avatar.vrm.humanoid;
const point = name => H.getRawBoneNode(name).getWorldPosition(new Vector3());
const ankle = s => point(s + 'Foot');
const flexion = s => {
  const knee = point(s + 'LowerLeg');
  return 180 - point(s + 'UpperLeg').sub(knee).angleTo(ankle(s).sub(knee)) * 180 / Math.PI;
};

H.resetNormalizedPose();
H.update();
avatar.root.updateMatrixWorld(true);
const v = new Vector3();
const soles = { left: [], right: [] };
avatar.vrm.scene.traverse(mesh => {
  if (!mesh.isSkinnedMesh) return;
  for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
    mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
    if (v.y < 0.045) soles[v.x > 0 ? 'left' : 'right'].push({ mesh, i });
  }
});
const bootHeight = side => {
  let low = Infinity;
  for (const { mesh, i } of soles[side]) {
    mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
    low = Math.min(low, v.y);
  }
  return low;
};
for (const s of sides) assert.ok(soles[s].length > 30, 'missing boot vertices');

let dt;
function tick() {
  ch.step(dt);
  avatar.focus.copy(ch.position).addScaledVector(ch.input.move, 4);
  avatar.focus.y += 1.35;
  avatar.update(dt);
  avatar.root.updateMatrixWorld(true);
  return ch.sfxEvents.splice(0);
}
function start(hz, x = -24, y = 0, z = 28, yaw = 0) {
  dt = 1 / hz;
  ch.input.move.set(0, 0, 0);
  Object.assign(ch.input, { walk: false, sprint: false, crouch: false });
  ch.teleport(x, y, z, yaw);
  avatar.glance.next = avatar.saccade.next = Infinity;
  for (let i = 0; i < hz; i++) tick();
  ch.input.walk = true;
}

// A held key on the first frame must work without an idle warm-up.
dt = 1 / 60;
ch.input.move.set(0, 0, 1);
ch.input.walk = true;
for (let i = 0; i < 90; i++) {
  tick();
  for (const side of sides) assert.ok(Number.isFinite(flexion(side)), 'non-finite knee at startup');
}
for (const hz of [30, 60, 120]) {
  start(hz);
  ch.input.move.set(0, 0, 1);
  const contacts = { left: 0, right: 0 }, steps = [];
  let air = 0, double = 0, low = Infinity, peak = -Infinity, delta = 0;
  const last = {}, range = { left: [180, 0], right: [180, 0] };
  for (let i = 0; i < 5 * hz; i++) {
    const events = tick();
    if (i < hz) continue;
    let count = 0, gap = Infinity;
    for (const s of sides) {
      const y = bootHeight(s), a = flexion(s);
      low = Math.min(low, y);
      gap = Math.min(gap, y);
      if (y < 0.008) { contacts[s]++; count++; }
      range[s][0] = Math.min(range[s][0], a);
      range[s][1] = Math.max(range[s][1], a);
      if (last[s] != null) delta = Math.max(delta, Math.abs(a - last[s]) * hz);
      last[s] = a;
    }
    peak = Math.max(peak, gap);
    air += Number(count === 0);
    double += Number(count === 2);
    for (const e of events) if (e.type === 'step') steps.push(e.side);
  }
  const n = 4 * hz;
  const support = sides.map(s => contacts[s] / n);
  console.log('walk', hz, 'Hz', { steps: steps.length, support: support.map(f => +f.toFixed(3)),
    double: +(double / n).toFixed(3), air, lowestMm: +(1000 * low).toFixed(1),
    maxGapMm: +(1000 * peak).toFixed(1), peakKneeRate: Math.round(delta) });
  assert.ok(ch.position.z > 33 && steps.length >= 7 && steps.length <= 9);
  for (let i = 1; i < steps.length; i++) assert.notEqual(steps[i], steps[i - 1]);
  assert.ok(support.every(f => f > 0.50 && f < 0.70) && Math.abs(support[0] - support[1]) < 0.07);
  assert.ok(double / n > 0.08 && double / n < 0.37 && air / n < 0.035);
  assert.ok(low > -0.004 && peak < 0.012, 'neither penetrating nor flying during level walking');
  for (const s of sides) {
    const [min, max] = range[s];
    assert.ok(min > 2 && min < 17 && max > 50 && max < 78, s + ' knee flexion ' + range[s]);
  }
  assert.ok(delta < 740, 'knee snap on level ground');
  ch.input.move.set(0, 0, 0);
  for (let i = 0; i < 2 * hz; i++) tick();
  for (const s of sides) assert.ok(bootHeight(s) < 0.009 && flexion(s) < 31, 'finish the step at rest');
}

// Turns, crouching, switching speed and stepping onto a ledge can all
// change the support foot. Include the boundary frames in the measurements.
function route(label, actions, maxTravel) {
  let movement = 0, head = 0;
  const states = new Set();
  let feet = sides.map(ankle), lastHead = point('head');
  for (const [seconds, degrees, mode] of actions) {
    const angle = degrees * Math.PI / 180;
    ch.input.move.set(Math.sin(angle), 0, Math.cos(angle));
    if (mode === 'stop') ch.input.move.set(0, 0, 0);
    ch.input.crouch = mode === 'low';
    ch.input.sprint = mode === 'sprint';
    ch.input.walk = !(ch.input.sprint || mode === 'run');
    for (let i = 0; i < Math.round(seconds / dt); i++) {
      if (mode === 'jump' && i === 0) ch.input.jump = true;
      tick();
      states.add(ch.state);
      const now = sides.map(ankle);
      const h = point('head');
      head = Math.max(head, h.distanceTo(lastHead));
      for (let j = 0; j < 2; j++) movement = Math.max(movement, now[j].distanceTo(feet[j]));
      feet = now; lastHead = h;
    }
  }
  console.log(label, 'largest frame displacement (cm) ankle', (100 * movement).toFixed(1), 'head', (100 * head).toFixed(1));
  assert.ok(movement < maxTravel && head < 0.10, label + ' discontinuity');
  return states;
}
start(60);
route('turns', [[1.37, 0], [1.6, -90], [1.7, 90], [1.6, 0, 'stop']], 0.115);
assert.ok(ch.speed < 0.01 && sides.every(s => bootHeight(s) < 0.012));
start(60);
route('crouch', [[2, 0, 'low'], [1.2, 60, 'low'], [1.4, 0]], 0.11);
start(60);
route('pace', [[1.37, 0], [0.6, 0, 'run'], [0.83, 0, 'sprint'], [0.5, 0], [1.14, 0, 'run'], [1.68, 0]], 0.21);
start(60);
assert.ok(route('jump', [[1.15, 0], [1.4, 30, 'jump'], [1.1, 80]], 0.14).has('air'));
assert.equal(ch.state, 'ground');
start(60, -3.6, 0, -1, -Math.PI / 2);
assert.ok(route('step up', [[3.5, -90]], 0.105).has('step'));
assert.ok(Math.abs(ch.feetY - 0.50) < 0.01);

// Take an actual step first, so this exercises the walking controller
// rather than only an idle passenger on the moving platform.
const platform = world.platforms[0];
start(60, platform.pos.x, platform.pos.y + 0.11, platform.pos.z);
ch.input.move.set(0, 0, 1);
for (let i = 0; i < 8; i++) tick();
ch.input.move.set(0, 0, 0);
for (let i = 0; i < 115; i++) tick();
const relative = s => ankle(s).sub(platform.pos);
const from = sides.map(relative);
let drift = 0;
for (let i = 0; i < 165; i++) {
  tick();
  sides.forEach((s, j) => { drift = Math.max(drift, from[j].distanceTo(relative(s))); });
}
console.log('ferry maximum ankle displacement (mm)', (1000 * drift).toFixed(2));
assert.ok(drift < 0.008 && ch.state === 'ground');
world.physics.free();

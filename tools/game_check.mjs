// Headless test of the playable character: real physics (Rapier), real animation runtime, no rendering.
// Everything is measured on the rendered (raw) skeleton, not on the controller's own idea of itself:
// speeds, sliding and sinking of the soles, where feet land, joint angles against their anatomical
// ranges, how a supporting foot stands (flat / edge / ball), lean of the trunk, arms against the body.
// What stills cannot show is measured between consecutive frames (turn rate of the feet, rate of the knee
// angle, acceleration of ankles and head), and every terrain course is repeated from start points 7 cm
// apart ("sweep"), because where a foot comes down depends on the phase she arrives with.
//   env: WORST=1 worst sole penetration per scenario, TRACE=1 per-frame traces, LAND=1 every landing,
//        POP=<deg/s> [POPA=<m/s2>] [POPH=<m/s2>] frames where a knee / ankle / the head jumps,
//        FOOT=<side>:<from>:<to> one foot frame by frame, SWEEP=1 failing sweep runs, SWEEPV=1 sweep in full,
//        NOPLAN=1 switches the foothold planning off (to compare),
//        SWEEPOFF=<m> shifts the start points of the sweeps (other step phases), SWEEPONLY=<name> one sweep,
//        ONLY=turns | taps only the turning scenarios, TURNV=1 their full reports,
//        TURNDBG=<name> / TAPDBG=<name> one turn frame by frame, DBGF=<from>:<to> controller state in a frame range
//   node tools/game_check.mjs [dump.json]     (dump.json: posed frames + world boxes for tools/preview.sh)
import fs from 'node:fs';
import { LOCAL } from './node_env.mjs';
import RAPIER from '@dimforge/rapier3d-compat';

const THREE = await import('three');
const { Avatar } = await import('../src/avatar.js');
const { Character, TUNING } = await import('../src/game/character.js');
const { LIMITS, SOLE: CORNERS } = await import('../src/game/legs.js');
const { buildWorld } = await import('../src/game/world.js');

await RAPIER.init();
const world = buildWorld(RAPIER, false);
const avatar = new Avatar();
await avatar.load(LOCAL + 'models/rizzi.vrm');
const scene = new THREE.Scene();
scene.add(avatar.root);
const ch = new Character(avatar, world, RAPIER);
await ch.load(LOCAL + 'animations/');
const H = avatar.vrm.humanoid;
if (process.env.NOPLAN) ch.legs.noPlan = true;
const dump = process.argv[2] ? { rest: null, frames: {}, order: [] } : null;
const bones = [];
avatar.vrm.scene.traverse((o) => { if (o.isBone) bones.push(o); });
const snap = () => {
  scene.updateMatrixWorld(true);
  const out = {};
  // model space of the VRM0 file: undo the avatar root transform but keep the world placement,
  // i.e. express bones in a frame where the file's axes are world axes rotated by pi about Y
  const flip = new THREE.Matrix4().makeRotationY(Math.PI);
  for (const b of bones) out[b.name] = flip.clone().multiply(b.matrixWorld).transpose().toArray().map((x) => +x.toFixed(5));
  return { bones: out, morphs: [], yaw: ch.yaw };
};
if (dump) {
  // rest pose reference for the Blender preview: T-pose at the origin
  const keep = avatar.root.position.clone(); const rot = avatar.root.rotation.clone();
  avatar.root.position.set(0, 0, 0); avatar.root.rotation.set(0, 0, 0); H.resetNormalizedPose(); H.update();
  dump.rest = snap();
  avatar.root.position.copy(keep); avatar.root.rotation.copy(rot);
}

const DT = 1 / 60;
const log = console.log.bind(console);
console.log = (...a) => { if (!quiet) log(...a); };
const restFootQ = {}, restToesQ = {};
let restHipsQ = null;
const restQ = {};
{
  H.resetNormalizedPose(); H.update(); scene.updateMatrixWorld(true);
  restHipsQ = avatar.root.quaternion.clone().invert().multiply(H.getRawBoneNode('hips').getWorldQuaternion(new THREE.Quaternion()));
  for (const n of ['hips', 'chest', 'upperChest', 'head', 'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg']) restQ[n] = avatar.root.quaternion.clone().invert().multiply(H.getRawBoneNode(n).getWorldQuaternion(new THREE.Quaternion()));
  for (const side of ['left', 'right']) {
    restFootQ[side] = avatar.root.quaternion.clone().invert().multiply(H.getRawBoneNode(`${side}Foot`).getWorldQuaternion(new THREE.Quaternion()));
    restToesQ[side] = avatar.root.quaternion.clone().invert().multiply(H.getRawBoneNode(`${side}Toes`).getWorldQuaternion(new THREE.Quaternion()));
  }
}
/** World axes of a rendered (raw) bone: her left, up and forward in the rest pose, as they are now. */
const axes = (name, restQ) => {
  const D = H.getRawBoneNode(name).getWorldQuaternion(new THREE.Quaternion()).multiply(restQ.clone().invert());
  return { left: new THREE.Vector3(1, 0, 0).applyQuaternion(D), up: new THREE.Vector3(0, 1, 0).applyQuaternion(D), fwd: new THREE.Vector3(0, 0, 1).applyQuaternion(D) };
};
/** Points of the rendered boot sole in world space: four corners of the rigid part and the tip of the toe cap. */
const solePoints = (side) => {
  const sgn = side === 'left' ? 1 : -1;
  const p = H.getRawBoneNode(`${side}Foot`).getWorldPosition(new THREE.Vector3());
  const a = axes(`${side}Foot`, restFootQ[side]);
  const out = {};
  for (const [k, c] of Object.entries(CORNERS)) out[k] = p.clone().addScaledVector(a.left, c[0] * sgn).addScaledVector(a.up, -ch.ankleH).addScaledVector(a.fwd, c[1]);
  const t = axes(`${side}Toes`, restToesQ[side]);
  out.toe = H.getRawBoneNode(`${side}Toes`).getWorldPosition(new THREE.Vector3()).addScaledVector(t.up, -0.039).addScaledVector(t.fwd, 0.046);
  return out;
};
let frame = 0;
const landings = [];
const stats = () => ({ n: 0, sum: 0, max: 0, pen: 0, deep: 0, slide: 0, slideN: 0, land: 0, badLand: 0 });
let foot = stats();
const last = { left: null, right: null };
// --- continuity of the motion: what stills cannot show. Between consecutive frames nothing may jump:
//     turn rate of each foot, rate of the knee angle, acceleration of the ankles and of the head
const motionStats = () => ({ foot: [], knee: [], ankleAcc: [], headAcc: [], toe: [], n: 0, warm: 0 });
let motion = motionStats();
const prevM = { left: null, right: null, head: null };
const motionProbe = () => {
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  for (const side of ['left', 'right']) {
    const q = H.getRawBoneNode(`${side}Foot`).getWorldQuaternion(new THREE.Quaternion());
    const hip = wp(`${side}UpperLeg`), knee = wp(`${side}LowerLeg`), ank = wp(`${side}Foot`);
    const kneeA = 180 - hip.clone().sub(knee).angleTo(ank.clone().sub(knee)) * 57.2958;
    const toe = ch.feet[side].toe * 57.2958;
    const p = prevM[side];
    if (p && motion.warm < 8) { prevM[side] = { q, kneeA, ank, v: ank.clone().sub(p.ank).multiplyScalar(1 / DT), toe, st: '' }; continue; }   // (settling after a teleport)
    if (p) {
      motion.foot.push((q.angleTo(p.q) * 57.2958) / DT);
      motion.knee.push(Math.abs(kneeA - p.kneeA) / DT);
      const st = () => { const f = ch.feet[side]; return `pl ${f.planted ? 1 : 0} lift ${f.lift.toFixed(3)} y ${(ank.y - ch.ankleH).toFixed(3)} x ${ank.x.toFixed(3)} z ${ank.z.toFixed(3)} gy ${f.gy.toFixed(3)} gc ${f.gc.toFixed(3)} hang ${f.hang.toFixed(3)} pole ${(f.pole ?? 0).toFixed(2)} back ${f.back.toFixed(2)} str ${f.stretch.toFixed(3)} heel ${f.heel.toFixed(3)} hipclip ${f.hip?.clipped ? 1 : 0} u ${f.plan ? f.plan.u.toFixed(2) : '-'} adj ${f.adj.length().toFixed(2)} hipsY ${wp('hips').y.toFixed(3)} tilt ${(ch.legs.tilt * 57.3).toFixed(0)} knee ${kneeA.toFixed(0)}`; };
      const now = st();
      if (process.env.POP && (Math.abs(kneeA - p.kneeA) / DT > +process.env.POP || ank.clone().sub(p.ank).multiplyScalar(1 / DT).sub(p.v ?? ank.clone().sub(p.ank).multiplyScalar(1 / DT)).length() / DT > +(process.env.POPA ?? 400))) console.log(`      pop ${frame} ${side}\n         before: ${p.st}\n         now:    ${now}`);
      p.stNow = now;
      motion.toe.push(Math.abs(toe - p.toe) / DT);
      const v = ank.clone().sub(p.ank).multiplyScalar(1 / DT);
      if (p.v) motion.ankleAcc.push(v.clone().sub(p.v).length() / DT);
      prevM[side] = { q, kneeA, ank, v, toe, st: now };
    } else prevM[side] = { q, kneeA, ank, v: null, toe, st: '' };
  }
  const head = wp('head'), ph = prevM.head;
  if (ph) {
    const v = head.clone().sub(ph.p).multiplyScalar(1 / DT);
    if (ph.v && motion.warm >= 8) {
      const a = v.clone().sub(ph.v).multiplyScalar(1 / DT);
      motion.headAcc.push(a.length());
      if (process.env.POP && a.length() > +(process.env.POPH ?? 90)) console.log(`      head ${frame} accel ${a.toArray().map((x) => x.toFixed(0)).join(',')} state ${ch.state} speed ${ch.speed.toFixed(2)} spd ${ch.spd.toFixed(2)} rootY ${ch.feetY.toFixed(3)} pelvis ${ch.pelvis.toFixed(3)} reach ${ch.reach.toFixed(3)} dip ${ch.dip.toFixed(3)} lean ${ch.lean.pitch.toFixed(3)},${ch.lean.roll.toFixed(3)} pos ${ch.position.x.toFixed(2)},${ch.position.z.toFixed(2)} blocked ${(ch.blockedT ?? 0).toFixed(2)}`);
    }
    prevM.head = { p: head, v };
  } else prevM.head = { p: head, v: null };
  motion.n++; motion.warm++;
};
const motionReset = () => { prevM.left = prevM.right = prevM.head = null; motion.warm = 0; };
const motionReport = (name) => {
  const r = motion; motion = motionStats();
  if (r.n < 20) return null;
  const top = (a, q = 1) => { if (!a.length) return 0; const b = [...a].sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.floor(q * (b.length - 1)))]; };
  const o = { foot: top(r.foot), foot95: top(r.foot, 0.95), knee: top(r.knee), knee95: top(r.knee, 0.95), ankle: top(r.ankleAcc), ankle95: top(r.ankleAcc, 0.95), head: top(r.headAcc), head95: top(r.headAcc, 0.95), toe: top(r.toe) };
  console.log(`   motion ${name.padEnd(16)} foot turns up to ${o.foot.toFixed(0)} deg/s (95%: ${o.foot95.toFixed(0)}) | knee ${o.knee.toFixed(0)} deg/s (95%: ${o.knee95.toFixed(0)}) | ankle accel ${o.ankle.toFixed(0)} m/s2 (95%: ${o.ankle95.toFixed(0)}) | head accel ${o.head.toFixed(0)} m/s2 (95%: ${o.head95.toFixed(0)}) | toes ${o.toe.toFixed(0)} deg/s`);
  return o;
};

// --- joints: the angles of the rendered skeleton against the anatomical ranges
const jointStats = () => ({ dorsi: -99, plantar: -99, ev: -99, inv: -99, toeUp: -99, toeDown: -99, knee: 0, hipFlex: -99, hipExt: -99, hipAbd: -99, hipAdd: -99, floatN: 0, standN: 0, edgeN: 0, ballN: 0 });
let joint = jointStats();
const jointProbe = (side) => {
  const sgn = side === 'left' ? 1 : -1;
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  const hip = wp(`${side}UpperLeg`), knee = wp(`${side}LowerLeg`), ank = wp(`${side}Foot`);
  const a = axes(`${side}Foot`, restFootQ[side]);
  const upN = knee.clone().sub(ank).normalize();
  const roll = Math.asin(clamp1(a.left.dot(upN)));
  const dorsi = Math.asin(clamp1(a.fwd.dot(upN) / Math.max(Math.cos(roll), 0.2))) * 57.2958, ev = sgn * roll * 57.2958;
  joint.dorsi = Math.max(joint.dorsi, dorsi); joint.plantar = Math.max(joint.plantar, -dorsi);
  joint.ev = Math.max(joint.ev, ev); joint.inv = Math.max(joint.inv, -ev);
  const t = axes(`${side}Toes`, restToesQ[side]);
  const ext = Math.asin(clamp1(t.fwd.dot(a.up))) * 57.2958;
  joint.toeUp = Math.max(joint.toeUp, ext); joint.toeDown = Math.max(joint.toeDown, -ext);
  joint.knee = Math.max(joint.knee, 180 - hip.clone().sub(knee).angleTo(ank.clone().sub(knee)) * 57.2958);
  // hip: direction of the thigh in the frame of the pelvis
  const pel = axes('hips', restHipsQ), th = knee.clone().sub(hip).normalize();
  const flex = Math.atan2(th.dot(pel.fwd), -th.dot(pel.up)) * 57.2958, abd = Math.asin(clamp1(th.dot(pel.left) * sgn)) * 57.2958;
  joint.hipFlex = Math.max(joint.hipFlex, flex); joint.hipExt = Math.max(joint.hipExt, -flex);
  joint.hipAbd = Math.max(joint.hipAbd, abd); joint.hipAdd = Math.max(joint.hipAdd, -abd);
  // how a supporting foot stands: flat, on an edge, on the ball - and never in the air
  // (not yet supporting: the first frames after the lock, and a leading foot that hangs over its spot until the body has come down to it)
  // (nor one that is still being set down past something it has just cleared: its clearance height is still above its support)
  if (ch.feet[side].planted && ch.feet[side].since > 0.07 && !(ch.feet[side].hang > 0.005) && !(ch.feet[side].gc > ch.feet[side].gy + ch.feet[side].air + 0.015)) {
    const pts = solePoints(side);
    const gap = {};
    for (const [k, q] of Object.entries(pts)) { const h = ch.groundAt(q.x, q.y, q.z, 0.3, 0.4); gap[k] = h ? q.y - h.point.y : 1; }
    const low = Math.min(...Object.values(gap));
    joint.standN++;
    if (low > 0.02) {
      joint.floatN++;
      const f = ch.feet[side];
      if (process.env.TRACE) console.log('      float', frame, side, 'low', low.toFixed(3), Object.entries(gap).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(' '), 'lift', f.lift.toFixed(3), 'gy', f.gy.toFixed(2), 'ground', f.ground.toFixed(2), 'gc', f.gc.toFixed(2), 'ankleY', (ank.y - ch.ankleH).toFixed(2), 'heel', f.heel.toFixed(3), 'stretch', f.stretch.toFixed(3), 'reach', ch.reach.toFixed(3), 'speed', ch.speed.toFixed(1));
    }
    const inn = Math.min(gap.heelIn, gap.ballIn), out = Math.min(gap.heelOut, gap.ballOut);
    if (Math.abs(inn - out) > 0.012) joint.edgeN++;
    if (Math.min(gap.heelIn, gap.heelOut) - Math.min(gap.ballIn, gap.ballOut) > 0.02) joint.ballN++;
  }
};
const jointReport = (name, strict = true) => {
  const r = joint; joint = jointStats();
  const pc = (n) => ((n / Math.max(1, r.standN)) * 100).toFixed(0);
  console.log(`   joints ${name.padEnd(16)} ankle: dorsiflexion ${r.dorsi.toFixed(0)}, plantarflexion ${r.plantar.toFixed(0)}, eversion ${r.ev.toFixed(0)}, inversion ${r.inv.toFixed(0)} | toes up ${r.toeUp.toFixed(0)}, down ${r.toeDown.toFixed(0)} | knee ${r.knee.toFixed(0)} | hip: flexion ${r.hipFlex.toFixed(0)}, extension ${r.hipExt.toFixed(0)}, abduction ${r.hipAbd.toFixed(0)}, adduction ${r.hipAdd.toFixed(0)} | supporting foot: on an edge ${pc(r.edgeN)}%, on the ball ${pc(r.ballN)}%, in the air ${pc(r.floatN)}%`);
  const A = LIMITS.ankle, tol = 1.5;
  if (strict) {
    expect(r.dorsi <= A.dorsi + tol && r.plantar <= A.plantar + tol, `${name}: ankle flexion within its range (${r.dorsi.toFixed(0)} up / ${r.plantar.toFixed(0)} down)`);
    expect(r.ev <= A.eversion + tol && r.inv <= A.inversion + tol, `${name}: ankle roll within its range (eversion ${r.ev.toFixed(0)} / inversion ${r.inv.toFixed(0)})`);
    expect(r.toeUp <= LIMITS.toes.extension + tol && r.toeDown <= LIMITS.toes.flexion + tol, `${name}: toes within their range (${r.toeUp.toFixed(0)} up / ${r.toeDown.toFixed(0)} down)`);
    expect(r.knee <= LIMITS.knee.flexion + tol, `${name}: knee within its range (${r.knee.toFixed(0)})`);
    const Hp = LIMITS.hip;
    expect(r.hipFlex <= Hp.flexion + tol && r.hipExt <= Hp.extension + tol && r.hipAbd <= Hp.abduction + tol && r.hipAdd <= Hp.adduction + tol, `${name}: hip within its range (flexion ${r.hipFlex.toFixed(0)}, extension ${r.hipExt.toFixed(0)}, abduction ${r.hipAbd.toFixed(0)}, adduction ${r.hipAdd.toFixed(0)})`);
    expect(r.floatN / Math.max(1, r.standN) < 0.05, `${name}: a supporting foot touches the ground (${pc(r.floatN)}% of frames in the air)`);
  }
  return r;
};
const footProbe = () => {
  for (const side of ['left', 'right']) {
    const node = H.getRawBoneNode(`${side}Foot`);
    const p = node.getWorldPosition(new THREE.Vector3());
    const f = ch.feet[side];
    // deepest point of the rendered sole (corners of the rigid part, tip of the toe cap) below the real surface, any phase
    for (const [key, s] of Object.entries(solePoints(side))) {
      const h = ch.groundAt(s.x, s.y, s.z, 0.3, 0.4);
      const fl = ch.groundAt(p.x, p.y, p.z, 0.3, 0.5);
      if (h && fl && h.point.y - fl.point.y > 0.12) { foot.riserN = (foot.riserN ?? 0) + 1; continue; }     // toe overlapping a riser: counted separately
      if (h && h.point.y - s.y < 0.25 && h.point.y - s.y > foot.deep) {
        foot.deep = h.point.y - s.y;
        if (process.env.TRACE && foot.deep > 0.02) console.log('      trace', frame, side, key, 'deep', foot.deep.toFixed(3), 'planted', f.planted, 'lift', f.lift.toFixed(3), 'gy', f.gy.toFixed(3), 'gc', f.gc.toFixed(3), 'back', f.back.toFixed(2), 'ground', f.ground.toFixed(2), 'toe', (f.toe * 57.3).toFixed(0), 'gap', f.gap.toFixed(3), 'plan', f.plan ? `${f.plan.u.toFixed(2)} y ${f.plan.y?.toFixed(2)} adj ${Math.hypot(f.plan.ax, f.plan.az).toFixed(2)}` : '-', 'ankleY', (p.y - ch.ankleH).toFixed(3), 'fwdY', axes(`${side}Foot`, restFootQ[side]).fwd.y.toFixed(2), 'z', p.z.toFixed(2));
        foot.worst = `${side} ${key} lift ${f.lift.toFixed(2)} ${f.planted ? 'planted' : 'swing'} dy ${f.dy.toFixed(2)} speed ${ch.speed.toFixed(1)} sole y ${s.y.toFixed(2)} surface ${h.point.y.toFixed(2)} ground under ankle ${f.ground.toFixed(2)}`;
      }
    }
    jointProbe(side);
    if (process.env.DBGF && frame >= +process.env.DBGF.split(':')[0] && frame <= +process.env.DBGF.split(':')[1]) log(`      dbg ${frame} ${side} pos ${ch.position.x.toFixed(3)},${ch.position.z.toFixed(3)} v ${ch.speed.toFixed(2)} yaw ${(ch.yaw * 57.3).toFixed(1)} w ${(ch.yawRate * 57.3).toFixed(0)} err ${(ch.turnErr * 57.3).toFixed(1)} want ${ch.turnWant.toFixed(2)} | ${f.planted ? 'P' : '-'} hd ${((f.hd ?? 0) * 57.3).toFixed(1)} lock ${f.lock.x.toFixed(3)},${f.lock.z.toFixed(3)} t ${f.tx.toFixed(3)},${f.tz.toFixed(3)} ground ${f.ground.toFixed(2)} gy ${f.gy.toFixed(2)} lift ${f.lift.toFixed(2)} ph ${ch.phase.toFixed(2)} back ${f.back.toFixed(3)} plan ${f.plan ? `${f.plan.x.toFixed(3)},${f.plan.z.toFixed(3)} y ${f.plan.y?.toFixed(2)} u ${f.plan.u.toFixed(2)} adj ${f.plan.ax.toFixed(2)},${f.plan.az.toFixed(2)}` : '-'} anim ${f.anim.x.toFixed(3)},${f.anim.z.toFixed(3)} off ${f.off.x.toFixed(3)},${f.off.z.toFixed(3)} adjNow ${f.adj.x.toFixed(3)},${f.adj.z.toFixed(3)} K ${ch.strideK.toFixed(2)}`);
    if (process.env.FOOT && side === process.env.FOOT.split(':')[0] && frame >= +process.env.FOOT.split(':')[1] && frame <= +process.env.FOOT.split(':')[2]) {
      const pts = solePoints(side), g = (q) => { const h = ch.groundAt(q.x, q.y, q.z, 0.3, 0.4); return h ? (q.y - h.point.y).toFixed(3) : '-'; };
      console.log('      foot', frame, side, 'phase', ch.phase.toFixed(3), 'speed', ch.speed.toFixed(2), 'spd', ch.spd.toFixed(2), 'K', ch.strideK.toFixed(2), 'tread', ch.tread.toFixed(2), 'cyc', ch.cycleTime.toFixed(2), 'anim', f.anim.x.toFixed(2), f.anim.z.toFixed(2), 'off', f.off.x.toFixed(2), f.off.z.toFixed(2), 'pl', f.planted ? 1 : 0, 'lift', f.lift.toFixed(3), 'stance', f.stance.toFixed(2), 'gy', f.gy.toFixed(3), 'gc', f.gc.toFixed(3), 'ankleY', (p.y - ch.ankleH).toFixed(3), 'x', p.x.toFixed(3), 'z', p.z.toFixed(3), 'back', f.back.toFixed(2), 'adj', f.adj.x.toFixed(2), f.adj.z.toFixed(2), 'plan', f.plan ? `u ${f.plan.u.toFixed(2)} y ${f.plan.y?.toFixed(2)} at ${f.plan.x.toFixed(2)},${f.plan.z.toFixed(2)}` : '-', 'gaps heelIn/Out ballIn/Out toe', g(pts.heelIn), g(pts.heelOut), g(pts.ballIn), g(pts.ballOut), g(pts.toe), 'ground', f.ground.toFixed(2));
    }
    // every landing: does the spot carry the whole sole (not across an edge, toes not in a riser)?
    if (f.landed) {
      f.landed = false;
      const a = axes(`${side}Foot`, restFootQ[side]).fwd.setY(0).normalize();
      foot.land++;
      const good = ch.legs.foothold(f.lock.x, f.lock.z, a.x, a.z, side === 'left' ? 1 : -1, avatar.root.position.y, 0.55);
      if (!good) foot.badLand++;
      landings.push({ side, x: f.lock.x, z: f.lock.z, moved: f.plan ? Math.hypot(f.plan.ax, f.plan.az) : 0 });
      if (process.env.LAND && !good) {
        const d = new THREE.Vector3(ch.vel.x, 0, ch.vel.z).normalize();
        const v = [-0.2, -0.15, -0.1, -0.05, 0, 0.05, 0.1, 0.15, 0.2].map((c) => `${c}:${ch.legs.foothold(f.lock.x + d.x * c, f.lock.z + d.z * c, d.x, d.z, side === 'left' ? 1 : -1, avatar.root.position.y, 0.55, 0.025) ? 'ok' : '-'}`);
        log('        candidates along the path from the lock:', v.join(' '), 'rootY', avatar.root.position.y.toFixed(2), 'gy', f.gy.toFixed(2), 'grade', ch.grade.toFixed(2), 'K', ch.strideK.toFixed(2), 'tread', ch.tread.toFixed(2), 'cycle', ch.cycleTime.toFixed(2));
      }
      if (process.env.LAND) console.log('      land', frame, side, good ? 'ok ' : 'BAD', 'lock', f.lock.x.toFixed(2), f.lock.z.toFixed(2), 'tread', (((f.lock.z - 4) / 0.32) % 1).toFixed(2), 'plan', f.plan ? `u ${f.plan.u.toFixed(2)} at ${f.plan.x.toFixed(2)},${f.plan.z.toFixed(2)} adj ${f.plan.ax.toFixed(2)},${f.plan.az.toFixed(2)} cand ${f.candLast}` : '-', 'adjNow', f.adj.x.toFixed(2), f.adj.z.toFixed(2), 'phase', ch.phase.toFixed(2));
    }
    if (f.lift > 0.03) { last[side] = null; continue; }   // below: only feet the animation considers planted
    const hit = ch.ray({ x: p.x, y: p.y + 0.5, z: p.z }, { x: 0, y: -1, z: 0 }, 2);
    if (hit) {
      const err = p.y - ch.ankleH - hit.point.y;       // sole height above the real surface
      foot.n++; foot.sum += Math.abs(err); foot.max = Math.max(foot.max, Math.abs(err)); if (err < -0.03) foot.pen++;
    }
    if (last[side] && f.planted) {
      const d = Math.hypot(p.x - last[side].x, p.z - last[side].z);
      foot.slide += d; foot.slideN++;
      if (process.env.TRACE && d > 0.01) console.log('      slide', frame, side, (d * 100).toFixed(1), 'cm, hip clipped', f.hip?.clipped, 'flex', ((f.hip?.flex ?? 0) * 57.3).toFixed(0), 'abd', ((f.hip?.abd ?? 0) * 57.3).toFixed(0), 'stretch', f.stretch.toFixed(3), 'heel', f.heel.toFixed(3), 'lift', f.lift.toFixed(3), 'tilt', (ch.legs.tilt * 57.3).toFixed(0), 'byTable', f.byTable);
    }
    last[side] = f.planted ? p : null;
  }
};
const run = (sec, input = {}, opt = {}) => {
  const n = Math.round(sec / DT);
  for (let i = 0; i < n; i++) {
    ch.input.move.set(...(opt.moveFn ? opt.moveFn(i * DT) : input.move ?? [0, 0, 0]));
    ch.input.sprint = !!input.sprint; ch.input.walk = !!input.walk;
    if (i === 0 && input.jump) ch.input.jump = true;
    if (i === 0 && input.roll) ch.input.roll = true;
    if (opt.jumpAt && Math.abs(i * DT - opt.jumpAt) < DT / 2) ch.input.jump = true;
    ch.step(DT);
    {
      // attention as in play.js: she looks where she is about to go, into the turn before the body has turned
      const facing = new THREE.Vector3(Math.sin(ch.yaw), 0, Math.cos(ch.yaw));
      const want = ch.input.move.lengthSq() > 0.01 ? ch.input.move.clone().setY(0).normalize() : facing;
      avatar.focus.copy(ch.position).addScaledVector(facing, 2.5).addScaledVector(want, 4).add(new THREE.Vector3(0, 1.35, 0));
    }
    avatar.update(DT);
    scene.updateMatrixWorld(true);
    if (ch.state === 'ground' && opt.probe !== false) { footProbe(); formProbe(); motionProbe(); if (frame % 4 === 0 && ch.speed > 0.5) armProbe(); } else { last.left = last.right = null; motionReset(); }
    // (DUMP_ONLY=walk,stairs DUMP_EVERY=3 DUMP_MAX=40: dense frames of a few scenarios, for looking at the motion)
    const only = process.env.DUMP_ONLY ? process.env.DUMP_ONLY.split(',') : null;
    const dEvery = only ? +(process.env.DUMP_EVERY ?? 3) : opt.dump?.every, dMax = only ? +(process.env.DUMP_MAX ?? 40) : opt.dump?.max ?? 99;
    if (dump && opt.dump && (!only || only.includes(opt.dump.name)) && frame % dEvery === 0 && dMax > dump.order.filter((k) => k.startsWith(opt.dump.name + '_')).length) {
      const key = `${opt.dump.name}_${String(frame).padStart(5, '0')}`;
      dump.frames[key] = snap(); dump.order.push(key);
    }
    opt.each?.(i * DT);
    frame++;
  }
};
// --- arms against the body: distance from wrist / palm / knuckles / forearm to the skinned torso surface
const torso = [];
avatar.vrm.scene.traverse((o) => {
  if (!o.isSkinnedMesh || !/Body/.test(o.name + (o.parent?.name ?? ''))) return;
  const pos = o.geometry.attributes.position, si = o.geometry.attributes.skinIndex, sw = o.geometry.attributes.skinWeight;
  const names = o.skeleton.bones.map((b) => b.name);
  for (let i = 0; i < pos.count; i += 2) {
    const y = pos.getY(i);
    if (y < 0.62 || y > 1.3 || Math.abs(pos.getX(i)) > 0.2) continue;
    let armW = 0;
    for (let k = 0; k < 4; k++) if (/Arm|Hand|Thumb|Index|Middle|Ring|Little/.test(names[si.getComponent(i, k)])) armW += sw.getComponent(i, k);
    if (armW < 0.25) torso.push({ mesh: o, i });
  }
});
const armStats = () => ({ min: 9, n: 0, close: 0 });
let arms = armStats();
const tv = new THREE.Vector3();
const armProbe = () => {
  const meshes = new Set(torso.map((t) => t.mesh));
  for (const m of meshes) m.skeleton.update();
  const pts = torso.map((t) => t.mesh.getVertexPosition(t.i, new THREE.Vector3()).applyMatrix4(t.mesh.matrixWorld));
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  for (const side of ['left', 'right']) {
    const w = wp(`${side}Hand`), k = wp(`${side}MiddleProximal`), e = wp(`${side}LowerArm`);
    for (const q of [w, k, w.clone().lerp(k, 0.5), w.clone().lerp(e, 0.4)]) {
      let d = 9;
      for (const p of pts) { const dd = tv.subVectors(p, q).lengthSq(); if (dd < d) d = dd; }
      d = Math.sqrt(d);
      arms.min = Math.min(arms.min, d); arms.n++; if (d < 0.03) arms.close++;
    }
  }
};
const armReport = (name) => {
  const r = arms; arms = armStats();
  console.log(`   arms ${name.padEnd(18)} closest hand/forearm bone to the body surface ${(r.min * 100).toFixed(1)}cm, samples nearer than 3cm (inside or touching) ${((r.close / Math.max(1, r.n)) * 100).toFixed(0)}%`);
  return r;
};

// --- leg form: step width, knees collapsing inwards, toes turned in, ankles rolled or pointed down
const formStats = () => ({ n: 0, width: 0, minWidth: 9, knee: 0, toeIn: 0, roll: 0, pitchDown: 0, trunk: 0, trunkMax: 0, trunkSide: 0, cross: -9, touch: 0, hands: 0, handsMax: 0, peak: 0, kneeOut: { left: 0, right: 0 }, kneeSwing: { left: 0, right: 0 } });
let form = formStats();
const prevAnk = { left: null, right: null }, prevKnee = { left: null, right: null };
// --- how a foot comes down. What reads as stamping is the speed the foot still has when the sole meets
//     the ground, and how late it is braked: measured on the rendered ankle against the real surface
//     under the sole, landing by landing (the last 10 cm, the last two frames, the stop itself)
const hist = { left: [], right: [] };
let lands = [];
const landProbe = () => {
  for (const side of ['left', 'right']) {
    const pts = solePoints(side), a = H.getRawBoneNode(`${side}Foot`).getWorldPosition(new THREE.Vector3());
    let gap = 9;
    for (const q of Object.values(pts)) { const h = ch.groundAt(q.x, q.y + 0.3, q.z, 0.3, 0.9); if (h) gap = Math.min(gap, q.y - h.point.y); }
    const hs = hist[side];
    if (hs.length && frame - hs[hs.length - 1].frame !== 1) hs.length = 0;
    hs.push({ frame, y: a.y, gap });
    if (hs.length > 40) hs.shift();
    const n = hs.length;
    if (n < 8 || !(gap < 0.004 && hs[n - 2].gap >= 0.004)) continue;
    let top = 0; for (const h of hs) top = Math.max(top, h.gap);
    if (top < 0.035) continue;                                  // (it has to have been in the air: a step, not a shuffle)
    const v = (i) => (hs[i - 1].y - hs[i].y) / DT;              // downward speed of the ankle
    let fast = 0, brake = 0;
    for (let i = 1; i < n; i++) if (hs[i - 1].gap < 0.1) { fast = Math.max(fast, v(i)); if (i > 1 && i >= n - 8) brake = Math.max(brake, (v(i - 1) - v(i)) / DT); }
    lands.push({ side, frame, hit: (v(n - 1) + v(n - 2)) / 2, fast, brake, close: (hs[n - 3].gap - hs[n - 1].gap) / (2 * DT), trace: process.env.LANDV ? hs.slice(-14).map((h) => `${(h.gap * 100).toFixed(1)}`).join(' ') : null });
  }
};
const landReport = (name) => {
  const L = lands; lands = [];
  if (!L.length) return null;
  const med = (k) => { const a = L.map((x) => x[k]).sort((p, q) => p - q); return a[a.length >> 1]; }, max = (k) => Math.max(...L.map((x) => x[k]));
  const r = { n: L.length, hit: med('hit'), hitMax: max('hit'), fast: med('fast'), fastMax: max('fast'), brake: max('brake'), close: med('close'), closeMax: max('close') };
  console.log(`   landings ${name.padEnd(14)} ${r.n}: the sole closes on the ground at ${r.close.toFixed(2)} m/s (worst ${r.closeMax.toFixed(2)}), the ankle comes down at ${r.hit.toFixed(2)} m/s (worst ${r.hitMax.toFixed(2)}), fastest in the last 10 cm ${r.fast.toFixed(2)} (worst ${r.fastMax.toFixed(2)}), braked at up to ${r.brake.toFixed(0)} m/s2`);
  if (process.env.LANDV) for (const x of L) if (x.hit > 0.3 || x.fast > 0.8) console.log(`      ${x.side} @${x.frame} hit ${x.hit.toFixed(2)} fast ${x.fast.toFixed(2)} brake ${x.brake.toFixed(0)} | gap cm: ${x.trace}`);
  // at a walk a foot is put down (flat ground and stairs alike); a runner's comes down harder, but no harder up a slope than on the flat
  const lim = ['walk', 'stairs', 'traverse 12', 'traverse 25'].includes(name) ? [0.45, 0.4] : ['jog', 'slope 12', 'slope 25'].includes(name) ? [1.2, 0.95] : null;
  if (lim) expect(r.closeMax < lim[0] && r.hitMax < lim[1], `${name}: feet are set down, not stamped (the sole closes on the ground at up to ${r.closeMax.toFixed(2)} m/s, the ankle comes down at up to ${r.hitMax.toFixed(2)})`);
  return r;
};
const formProbe = () => {
  landProbe();
  if (ch.speed < 0.5) return;
  const rq = avatar.root.quaternion, left = new THREE.Vector3(1, 0, 0).applyQuaternion(rq), fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(rq);
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  const aL = wp('leftFoot'), aR = wp('rightFoot');
  const width = aL.clone().sub(aR).dot(left);
  form.n++; form.width += width; form.minWidth = Math.min(form.minWidth, width);
  // trunk: the line from the pelvis to the base of the neck, against the vertical
  const tr = wp('neck').sub(wp('hips'));
  const tp = Math.atan2(tr.dot(fwd), tr.y) * 57.3, ts = Math.abs(Math.atan2(tr.dot(left), tr.y)) * 57.3;
  form.trunk += tp; form.trunkMax = Math.max(form.trunkMax, tp); form.trunkSide = Math.max(form.trunkSide, ts);
  // how hard the feet are set down: downward speed of the ankle in the last 2.5 cm above the ground; how high they are carried
  for (const side of ['left', 'right']) {
    const a = wp(`${side}Foot`), h = a.y - ch.ankleH - ch.feet[side].gy, pa = prevAnk[side];
    if (pa && frame - pa.frame === 1 && h < 0.025 && h > 0.002 && !ch.feet[side].planted) form.touch = Math.max(form.touch, (pa.y - a.y) / DT);
    form.peak = Math.max(form.peak, h);
    prevAnk[side] = { y: a.y, frame };
  }
  // how far from the body the hands hang
  { const hl = wp('leftHand').sub(wp('hips')).dot(left), hr = -wp('rightHand').sub(wp('hips')).dot(left); form.hands += (hl + hr) / 2; form.handsMax = Math.max(form.handsMax, hl, hr); }
  // legs crossing: with both feet near the ground, a knee on the wrong side of the other one
  if (ch.feet.left.lift < 0.08 && ch.feet.right.lift < 0.08) form.cross = Math.max(form.cross, -wp('leftLowerLeg').sub(wp('rightLowerLeg')).dot(left));
  for (const [side, sgn] of [['left', 1], ['right', -1]]) {
    const hip = wp(`${side}UpperLeg`), knee = wp(`${side}LowerLeg`), ank = side === 'left' ? aL : aR;
    const t = knee.clone().sub(hip).dot(ank.clone().sub(hip)) / ank.distanceToSquared(hip);
    const onLine = hip.clone().lerp(ank, t);
    form.knee = Math.max(form.knee, -knee.clone().sub(onLine).dot(left) * sgn);            // metres inwards
    // sideways position of the knee (out of the line from hip to ankle), and how fast it moves sideways
    const ko = knee.clone().sub(onLine).dot(left) * sgn;
    form.kneeOut[side] = Math.max(form.kneeOut[side], ko);
    if (prevKnee[side] && frame - prevKnee[side].frame === 1) form.kneeSwing[side] = Math.max(form.kneeSwing[side], Math.abs(ko - prevKnee[side].ko) / DT);
    prevKnee[side] = { ko, frame };
    const node = H.getRawBoneNode(`${side}Foot`);
    const D = node.getWorldQuaternion(new THREE.Quaternion()).multiply(restFootQ[side].clone().invert()).multiply(rq.clone().invert());
    const ff = fwd.clone().applyQuaternion(D), fu = new THREE.Vector3(0, 1, 0).applyQuaternion(D);
    const yaw = Math.atan2(ff.dot(left), ff.dot(fwd)) * sgn * 57.3;                        // + = toes out
    if (ch.feet[side].lift < 0.06) form.toeIn = Math.max(form.toeIn, -yaw);       // near the ground only (a foot kicked up behind points anywhere)
    if (ch.feet[side].planted) {
      const sideAxis = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), ff.clone().setY(0).normalize());
      form.roll = Math.max(form.roll, Math.abs(Math.asin(clamp1(fu.dot(sideAxis)))) * 57.3);
      form.pitchDown = Math.max(form.pitchDown, -Math.asin(clamp1(ff.y)) * 57.3);
    }
  }
};
const clamp1 = (x) => Math.max(-1, Math.min(1, x));
const formReport = (name) => {
  const r = { ...form, width: form.width / Math.max(1, form.n), trunk: form.trunk / Math.max(1, form.n), hands: form.hands / Math.max(1, form.n) };
  console.log(`   form ${name.padEnd(18)} trunk forward mean ${r.trunk.toFixed(1)}deg max ${r.trunkMax.toFixed(1)}deg, sideways max ${r.trunkSide.toFixed(1)}deg | feet carried up to ${(r.peak * 100).toFixed(0)}cm, set down at ${r.touch.toFixed(2)} m/s | hands ${(r.hands * 100).toFixed(0)}cm from the midline (max ${(r.handsMax * 100).toFixed(0)}) | knee sideways: left out to ${(r.kneeOut.left * 100).toFixed(1)}cm at up to ${r.kneeSwing.left.toFixed(2)} m/s, right ${(r.kneeOut.right * 100).toFixed(1)}cm at ${r.kneeSwing.right.toFixed(2)} m/s | knees closest ${r.cross < -8 ? '-' : (-r.cross * 100).toFixed(1) + 'cm'} | step width mean ${(r.width * 100).toFixed(1)}cm min ${(r.minWidth * 100).toFixed(1)}cm | knee inwards max ${(r.knee * 100).toFixed(1)}cm | toe-in max ${r.toeIn.toFixed(0)}deg | planted foot: roll max ${r.roll.toFixed(0)}deg, toes-down max ${r.pitchDown.toFixed(0)}deg`);
  form = formStats();
  r.land = landReport(name);
  if (r.cross > -8) expect(r.cross < -0.02, `${name}: legs do not cross (knees ${(-r.cross * 100).toFixed(1)} cm apart at the closest)`);
  if (['walk', 'jog'].includes(name)) {
    const sw = Math.max(r.kneeSwing.left, r.kneeSwing.right);
    expect(sw < 1.1, `${name}: knees do not jerk sideways (${sw.toFixed(2)} m/s)`);
  }
  if (name === 'walk') {
    expect(r.touch < 0.3, `walk: feet are set down softly (${r.touch.toFixed(2)} m/s at the ground)`);
    expect(r.peak < 0.15, `walk: feet are not lifted like on parade (${(r.peak * 100).toFixed(0)} cm)`);
    expect(r.hands < 0.185 && r.handsMax < 0.22, `walk: arms hang by the body, not spread (hands ${(r.hands * 100).toFixed(0)} cm from the midline, max ${(r.handsMax * 100).toFixed(0)})`);
  }
  if (name === 'jog') expect(r.trunk < 9, `jog: runs upright (trunk leans ${r.trunk.toFixed(1)} deg forward on average)`);
  if (name === 'sprint') expect(r.trunk < 12, `sprint: runs upright (trunk leans ${r.trunk.toFixed(1)} deg forward on average)`);
  if (['walk', 'jog', 'sprint', 'stairs'].includes(name)) {
    expect(r.knee < 0.045, `${name}: knees do not collapse inwards (${(r.knee * 100).toFixed(1)} cm)`);
    expect(r.toeIn < 6, `${name}: feet are not turned in (${r.toeIn.toFixed(0)} deg)`);
    expect(r.minWidth > 0.08, `${name}: feet do not land on one line (min step width ${(r.minWidth * 100).toFixed(1)} cm)`);
    if (name !== 'stairs') expect(r.roll < 8, `${name}: planted feet are not rolled over (${r.roll.toFixed(0)} deg)`);
  }
  return r;
};
// --- standing still: how each foot stands, where the knees are, is she in balance
const SEG = [['head', 'head', 0.08], ['hips', 'neck', 0.5], ['leftUpperArm', 'leftLowerArm', 0.03], ['rightUpperArm', 'rightLowerArm', 0.03], ['leftLowerArm', 'leftHand', 0.025], ['rightLowerArm', 'rightHand', 0.025],
  ['leftUpperLeg', 'leftLowerLeg', 0.1], ['rightUpperLeg', 'rightLowerLeg', 0.1], ['leftLowerLeg', 'leftFoot', 0.045], ['rightLowerLeg', 'rightFoot', 0.045], ['leftFoot', 'leftToes', 0.015], ['rightFoot', 'rightToes', 0.015]];
/** Centre of mass from the usual body segment masses (each segment at the middle of its bone). */
const centreOfMass = () => {
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  const c = new THREE.Vector3(); let m = 0;
  for (const [a, b, w] of SEG) { c.addScaledVector(wp(a).lerp(wp(b), 0.5), w); m += w; }
  return c.multiplyScalar(1 / m);
};
/** Where the centre of mass is over the feet: across (0 = right ankle, 1 = left ankle) and along (metres in front of the ankles; the sole reaches from -0.05 to +0.14). */
const balance = () => {
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  const c = centreOfMass(), l = wp('leftFoot'), r = wp('rightFoot');
  const fwd = new THREE.Vector3(Math.sin(ch.yaw), 0, Math.cos(ch.yaw)), left = new THREE.Vector3(fwd.z, 0, -fwd.x);
  const mid = l.clone().lerp(r, 0.5);
  const width = l.clone().sub(r).dot(left);
  return { across: 0.5 + c.clone().sub(mid).dot(left) / Math.max(width, 0.02), along: c.clone().sub(mid).dot(fwd), width };
};
const standReport = (name, uphill) => {
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  const fwd = new THREE.Vector3(Math.sin(ch.yaw), 0, Math.cos(ch.yaw)), left = new THREE.Vector3(fwd.z, 0, -fwd.x);
  const feet = {};
  for (const side of ['left', 'right']) {
    const pts = solePoints(side), gap = {};
    for (const [k, q] of Object.entries(pts)) { const h = ch.groundAt(q.x, q.y, q.z, 0.3, 0.4); gap[k] = h ? q.y - h.point.y : 1; }
    const inn = Math.min(gap.heelIn, gap.ballIn), out = Math.min(gap.heelOut, gap.ballOut);
    const a = axes(`${side}Foot`, restFootQ[side]);
    const hip = wp(`${side}UpperLeg`), knee = wp(`${side}LowerLeg`), ank = wp(`${side}Foot`);
    feet[side] = {
      roll: Math.asin(clamp1(a.left.y)) * 57.2958 * (side === 'left' ? 1 : -1),      // + = outer edge higher (world)
      edge: Math.abs(inn - out) > 0.012 ? (inn < out ? 'inner edge' : 'outer edge') : 'flat', lift: Math.max(inn, out), low: Math.min(inn, out),
      knee: 180 - hip.clone().sub(knee).angleTo(ank.clone().sub(knee)) * 57.2958, ev: ch.feet[side].ankle.ev * 57.2958,
    };
  }
  const kneeSep = wp('leftLowerLeg').sub(wp('rightLowerLeg')).dot(left);
  const tr = wp('neck').sub(wp('hips'));
  const side = Math.atan2(tr.dot(left), tr.y) * 57.2958, fw = Math.atan2(tr.dot(fwd), tr.y) * 57.2958;
  const b = balance();
  const f = (x) => `${x.edge}${x.edge === 'flat' ? '' : ` (other edge ${(x.lift * 100).toFixed(1)} cm up)`}, sole rolled ${x.roll.toFixed(0)} deg, ankle eversion ${x.ev.toFixed(0)}, knee bent ${x.knee.toFixed(0)}`;
  console.log(`   stand ${name.padEnd(16)} left foot: ${f(feet.left)} | right foot: ${f(feet.right)}`);
  console.log(`   ${' '.repeat(22)} knees ${(kneeSep * 100).toFixed(1)} cm apart | trunk ${side.toFixed(1)} deg sideways, ${fw.toFixed(1)} forward | centre of mass: ${(b.across * 100).toFixed(0)}% across the stance (0 = right foot, 100 = left), ${(b.along * 100).toFixed(1)} cm in front of the ankles`);
  expect(kneeSep > 0.06, `${name}: knees side by side, not crossed (${(kneeSep * 100).toFixed(1)} cm)`);
  expect(Math.abs(side) < 4 && Math.abs(fw) < 9, `${name}: trunk upright (${side.toFixed(1)} sideways, ${fw.toFixed(1)} forward)`);
  expect(b.across > 0.05 && b.across < 0.95 && b.along > -0.04 && b.along < 0.13, `${name}: centre of mass over the feet (${(b.across * 100).toFixed(0)}% across, ${(b.along * 100).toFixed(1)} cm forward)`);
  expect(feet.left.low < 0.012 && feet.right.low < 0.012 && feet.left.low > -0.012 && feet.right.low > -0.012, `${name}: both feet on the ground (${(feet.left.low * 100).toFixed(1)} / ${(feet.right.low * 100).toFixed(1)} cm)`);
  if (uphill) {
    const up = feet[uphill], down = feet[uphill === 'left' ? 'right' : 'left'];
    expect(up.knee > down.knee + 5, `${name}: the uphill knee is the bent one (${up.knee.toFixed(0)} vs ${down.knee.toFixed(0)} deg)`);
  }
  return { feet, kneeSep, b };
};
const P = () => ch.position.toArray().map((x) => +x.toFixed(2));
const teleport0 = ch.teleport.bind(ch);
ch.teleport = (...a) => { teleport0(...a); hist.left.length = hist.right.length = 0; last.left = last.right = null; motionReset(); motion = motionStats(); };
const report = (name, extra = '') => {
  const slide = foot.slideN ? (foot.slide / (foot.slideN * DT)) * 100 : 0;      // cm/s of a planted foot
  console.log(name.padEnd(22), 'pos', P().join(',').padEnd(18), ch.state.padEnd(6), `ankle err ${(foot.n ? (foot.sum / foot.n) * 100 : 0).toFixed(1)}cm, sole below surface max ${(foot.deep * 100).toFixed(1)}cm, planted-foot slide ${slide.toFixed(1)}cm/s, landings on an edge ${foot.badLand}/${foot.land}`, extra);
  if (process.env.WORST && foot.deep > 0.015) console.log('      worst:', foot.worst);
  if (process.env.WORST && foot.riserN) console.log(`      toe/heel overlapped a riser in ${foot.riserN} frames`);
  const r = { deep: foot.deep, slide, badLand: foot.badLand, land: foot.land, worst: foot.worst };
  foot = stats();
  const strict = !/roll|climb|step onto|jump/.test(name);
  r.joint = jointReport(name, strict);
  r.motion = motionReport(name);
  if (strict && r.motion && !/sprint|slope 52/.test(name)) {
    expect(r.motion.knee < 1450, `${name}: no jerks in the knees (${r.motion.knee.toFixed(0)} deg/s between two frames)`);
    expect(r.motion.toe < 900, `${name}: toes do not snap (${r.motion.toe.toFixed(0)} deg/s)`);
    expect(r.motion.head < 60, `${name}: no jolts of the head (${r.motion.head.toFixed(0)} m/s2)`);
  }
  if (strict) {
    // (rubble: the corner of a slab next to the foot may graze the sole for a frame or two)
    expect(r.deep < (/rubble/.test(name) ? 0.07 : 0.02), `${name}: the sole stays out of the ground (deepest ${(r.deep * 100).toFixed(1)} cm)`);
    expect(r.badLand <= Math.max(1, r.land * 0.1), `${name}: feet are put down where the whole sole is carried (${r.badLand} of ${r.land} landings on an edge)`);
    expect(r.slide < 6, `${name}: planted feet do not slide (${r.slide.toFixed(1)} cm/s)`);
  }
  return r;
};
let ok = true, quiet = false;
const expect = (cond, msg) => { if (!cond && !quiet) { ok = false; log('   FAIL:', msg); } };

// --- turns. What makes a turn look wrong is measured on the rendered skeleton: a supporting foot that
//     twists on the ground under her, feet that slide, a body that spins faster than legs can step it
//     round, legs that cross, and a trunk that turns as one rigid piece (head, chest and pelvis at once)
const headingOf = (v) => Math.atan2(v.x, v.z);
const adiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
const DEG = 57.2958;
function turnScenario(name, start, before, input, sec, opt = {}) {
  const q = quiet; quiet = !process.env.TURNV;
  ch.teleport(...start); run(0.5);
  if (before) run(before.sec, before.input);
  report('x'); formReport('x');
  const yaw0 = ch.yaw, p0 = ch.position;
  const free = opt.spin || opt.still;                 // no heading to come round to: a steady arc, a straight line, standing
  const target = free ? null : headingOf(new THREE.Vector3(...input.move));
  const total = free ? 0 : Math.abs(adiff(target, yaw0));
  const sign = free ? Math.sign(opt.spin || 1) : Math.sign(adiff(target, yaw0)) || 1;
  const T = { tDone: null, moved: 0, wMax: 0, aMax: 0, twistRate: 0, twist: 0, pivot: 0, plants: 0, toeOut: -99, toeIn: -99, flatOut: -99, flatIn: -99, kneeOut: -99, kneeIn: -99, kneeTurn: 0, wrung: 0, sep: 9, kneeSep: 9, head: -99, chest: -99, slow: 9, v0: ch.speed, bank: 0, far: 0, pelvis: 0, steps: [] };
  const prev = { left: null, right: null, w: 0 };
  let t = 0, yawPrev = ch.yaw, turned = 0;
  run(sec, input, { moveFn: opt.spin ? (ti) => [Math.sin(yaw0 + opt.spin * ti), 0, Math.cos(yaw0 + opt.spin * ti)] : null, dump: opt.dump ? { name: opt.dump, every: opt.every ?? 5, max: opt.max ?? 16 } : null, each: (ti) => {
    t += DT;
    const w = adiff(ch.yaw, yawPrev) / DT; yawPrev = ch.yaw; turned += w * DT;
    T.wMax = Math.max(T.wMax, Math.abs(w) * DEG); T.aMax = Math.max(T.aMax, (Math.abs(w - prev.w) / DT) * DEG); prev.w = w;
    const pelvis = headingOf(axes('hips', restQ.hips).fwd), chest = headingOf(axes('upperChest', restQ.upperChest).fwd), head = headingOf(axes('head', restQ.head).fwd);
    const turning = target !== null ? Math.abs(adiff(target, ch.yaw)) > 0.17 : true;
    if (turning) {
      // who leads: how far the head and the chest are turned into the turn ahead of the pelvis
      T.head = Math.max(T.head, adiff(head, pelvis) * sign * DEG); T.chest = Math.max(T.chest, adiff(chest, pelvis) * sign * DEG);
    } else if (T.tDone === null) { T.tDone = t; T.moved = ch.position.distanceTo(p0); }
    T.slow = Math.min(T.slow, ch.speed);
    const out = ch.position.sub(p0); T.far = Math.max(T.far, Math.abs(out.x * Math.cos(yaw0) - out.z * Math.sin(yaw0)));
    const tr = H.getRawBoneNode('neck').getWorldPosition(new THREE.Vector3()).sub(H.getRawBoneNode('hips').getWorldPosition(new THREE.Vector3()));
    T.bank = Math.max(T.bank, Math.atan2(tr.x * Math.cos(ch.yaw) - tr.z * Math.sin(ch.yaw), tr.y) * sign * DEG);
    const pl = new THREE.Vector3(Math.cos(pelvis), 0, -Math.sin(pelvis));
    const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
    if (ch.state === 'ground') {
      T.sep = Math.min(T.sep, wp('leftFoot').distanceTo(wp('rightFoot'))); T.kneeSep = Math.min(T.kneeSep, wp('leftLowerLeg').distanceTo(wp('rightLowerLeg')));
      T.cross = Math.min(T.cross ?? 9, wp('leftFoot').sub(wp('rightFoot')).dot(pl));
    }
    const hz = (n) => { const l = axes(n, restQ[n]).left; return Math.atan2(-l.z, l.x); };      // where a hinge (knee) points: its axis x up
    if (process.env.TURNDBG && name.includes(process.env.TURNDBG)) {
      const F = (side, sgn) => { const f = ch.feet[side]; return `${f.planted ? 'P' : '-'} lift ${f.lift.toFixed(2)} rel ${(adiff(f.hd, ch.yaw) * sgn * DEG).toFixed(0).padStart(3)} tw ${(f.twist * DEG).toFixed(0).padStart(3)} air ${(f.air ?? 0).toFixed(3)} rearm ${(f.rearm ?? 0).toFixed(2)} h ${(H.getRawBoneNode(side + 'Foot').getWorldPosition(new THREE.Vector3()).y - ch.ankleH - f.gy).toFixed(3)}`; };
      const K = (side, sgn) => `th ${(adiff(hz(side + 'UpperLeg'), pelvis) * sgn * DEG).toFixed(0).padStart(3)} sh ${(adiff(hz(side + 'LowerLeg'), pelvis) * sgn * DEG).toFixed(0).padStart(3)} ft ${(adiff(headingOf(axes(side + 'Foot', restFootQ[side]).fwd), pelvis) * sgn * DEG).toFixed(0).padStart(3)}`;
      log(`        L ${K('left', 1)} | R ${K('right', -1)}`);
      log(`   ${t.toFixed(2)} yaw ${(turned * DEG).toFixed(0).padStart(4)} w ${(w * DEG).toFixed(0).padStart(4)} v ${ch.speed.toFixed(2)} ph ${ch.phase.toFixed(2)} cyc ${ch.cycleTime.toFixed(2)} K ${ch.strideK.toFixed(2)} | L ${F('left', 1)} | R ${F('right', -1)} | knees ${(wp('leftLowerLeg').distanceTo(wp('rightLowerLeg')) * 100).toFixed(0)} ankles ${(wp('leftFoot').distanceTo(wp('rightFoot')) * 100).toFixed(0)} wI ${Object.entries(ch.weights).filter(([, x]) => x > 0.02).map(([n, x]) => n + ':' + x.toFixed(2)).join(' ')}`);
    }
    for (const [side, sgn] of [['left', 1], ['right', -1]]) {
      const f = ch.feet[side], h = headingOf(axes(`${side}Foot`, restFootQ[side]).fwd), p = prev[side];
      const on = f.planted && ch.state === 'ground';
      const flat = on && f.lift < 0.02;                 // the heel is down: the foot carries her on its whole sole
      // the knee: where it points against the pelvis (the thigh turned in the hip), and against its own foot
      // (a knee is a hinge: what the foot is turned by against the shin shows as a wrung ankle)
      if (ch.state === 'ground') {
        const knee = hz(`${side}UpperLeg`), kr = adiff(knee, pelvis) * sgn * DEG;
        T.kneeOut = Math.max(T.kneeOut, kr); T.kneeIn = Math.max(T.kneeIn, -kr);
        if (f.lift < 0.1) { const l = axes(`${side}Foot`, restFootQ[side]).left; T.wrung = Math.max(T.wrung, Math.abs(adiff(Math.atan2(-l.z, l.x), hz(`${side}LowerLeg`))) * DEG); }
        if (p && p.kr !== undefined) T.kneeTurn = Math.max(T.kneeTurn, Math.abs(kr - p.kr) / DT);
        prev.kr ??= {}; prev.kr[side] = kr;
      }
      if (on) {
        // hip rotation: where the supporting foot points against the pelvis (+ = toes out)
        const rel = adiff(h, pelvis) * sgn * DEG;
        T.toeOut = Math.max(T.toeOut, rel); T.toeIn = Math.max(T.toeIn, -rel);
        if (flat) { T.flatOut = Math.max(T.flatOut, rel); T.flatIn = Math.max(T.flatIn, -rel); }
        if (p && p.on) {
          const d = adiff(h, p.h) * DEG;
          if (flat && p.flat) { T.twistRate = Math.max(T.twistRate, Math.abs(d) / DT); p.acc += d; T.twist = Math.max(T.twist, Math.abs(p.acc)); }
          else { p.piv += d; T.pivot = Math.max(T.pivot, Math.abs(p.piv)); }
        }
        if (!p || !p.on) { T.plants++; T.steps.push(`${side[0]}${(turned * DEG).toFixed(0)}`); }
      }
      prev[side] = { on, flat, h, acc: on && p && p.on ? p.acc : 0, piv: on && p && p.on ? p.piv : 0, kr: prev.kr?.[side] };
    }
  } });
  const r = report('x'); const fr = formReport('x');
  quiet = q;
  T.slide = r.slide; T.knee = r.motion?.knee ?? 0; T.headAcc = r.motion?.head ?? 0; T.deep = r.deep; T.turned = turned * DEG;
  log(`turn ${name.padEnd(26)} ${free ? `${T.turned.toFixed(0)} deg in ${sec} s` : `${(total * DEG).toFixed(0)} deg in ${T.tDone === null ? '> ' + sec : T.tDone.toFixed(2)} s`}, peak ${T.wMax.toFixed(0)} deg/s (${T.aMax.toFixed(0)} deg/s2) | moved ${T.moved.toFixed(2)} m by then, path ${T.far.toFixed(2)} m wide, slowest ${T.slow.toFixed(2)} m/s (from ${T.v0.toFixed(2)}) | steps ${T.plants}: ${T.steps.slice(0, 9).join(' ')}`);
  log(`     supporting foot twists on the ground up to ${T.twist.toFixed(0)} deg (${T.twistRate.toFixed(0)} deg/s), pivots on its ball ${T.pivot.toFixed(0)} deg, slides ${T.slide.toFixed(1)} cm/s | against the pelvis: toes out ${T.toeOut.toFixed(0)}, in ${T.toeIn.toFixed(0)} deg (heel down: ${T.flatOut.toFixed(0)}, ${T.flatIn.toFixed(0)}), knees out ${T.kneeOut.toFixed(0)}, in ${T.kneeIn.toFixed(0)} (${T.kneeTurn.toFixed(0)} deg/s), foot against its knee ${T.wrung.toFixed(0)} | ankles ${(T.sep * 100).toFixed(0)} cm apart at the closest (${(T.cross * 100).toFixed(0)} across the pelvis), knees ${(T.kneeSep * 100).toFixed(0)} | head leads the pelvis by ${T.head.toFixed(0)} deg, chest by ${T.chest.toFixed(0)} | leans in ${T.bank.toFixed(0)} deg | knee ${T.knee.toFixed(0)} deg/s, head ${T.headAcc.toFixed(0)} m/s2, sole ${(T.deep * 100).toFixed(1)} cm`);
  return T;
}
function turnChecks() {
  const R = {};
  const walk = (m) => ({ move: m, walk: true });
  const at = [20, 0, 20, 0];
  const L90 = [1, 0, 0], R90 = [-1, 0, 0], B = [0, 0, -1], L45 = [0.7071, 0, 0.7071], F = [0, 0, 1];
  // (for comparison: the same figures with no turn at all)
  R.walk0 = turnScenario('walking straight', at, { sec: 1.2, input: walk(F) }, walk(F), 2.0, { spin: 1e-6 });
  R.jog0 = turnScenario('jogging straight', at, { sec: 1.2, input: { move: F } }, { move: F }, 2.0, { spin: 1e-6 });
  R.sprint0 = turnScenario('sprinting straight', at, { sec: 1.6, input: { move: F, sprint: true } }, { move: F, sprint: true }, 2.0, { spin: 1e-6 });
  R.idle0 = turnScenario('standing still', at, null, {}, 1.5, { still: true });
  // standing: she turns round by stepping, then walks off
  R.stand45 = turnScenario('standing, 45 (walk)', at, null, walk(L45), 2.0);
  R.stand90 = turnScenario('standing, 90 (walk)', at, null, walk(L90), 2.0, { dump: 'stand90', every: 4, max: 24 });
  R.stand90r = turnScenario('standing, 90 right (walk)', at, null, walk(R90), 2.0);
  R.stand180 = turnScenario('standing, 180 (walk)', at, null, walk(B), 2.6, { dump: 'stand180', every: 5, max: 24 });
  R.stand180j = turnScenario('standing, 180 (jog)', at, null, { move: B }, 2.6);
  // walking
  for (const [k, ph] of [['a', 0.9], ['b', 1.15], ['c', 1.4]]) {
    R['walk90' + k] = turnScenario(`walking, 90 (${k})`, at, { sec: ph, input: walk(F) }, walk(L90), 2.4, k === 'a' ? { dump: 'walk90', every: 5, max: 24 } : {});
    R['walk180' + k] = turnScenario(`walking, 180 (${k})`, at, { sec: ph, input: walk(F) }, walk(B), 3.0, k === 'a' ? { dump: 'walk180', every: 6, max: 24 } : {});
  }
  R.walk45 = turnScenario('walking, 45', at, { sec: 1.2, input: walk(F) }, walk(L45), 2.0);
  R.walkArc = turnScenario('walking, steady 60 deg/s', at, { sec: 1.2, input: walk(F) }, walk(F), 4.0, { spin: 60 / DEG });
  // running
  for (const [k, ph] of [['a', 1.0], ['b', 1.2]]) {
    R['jog90' + k] = turnScenario(`jogging, 90 (${k})`, at, { sec: ph, input: { move: F } }, { move: L90 }, 2.2, k === 'a' ? { dump: 'jog90', every: 4, max: 24 } : {});
    R['jog180' + k] = turnScenario(`jogging, 180 (${k})`, at, { sec: ph, input: { move: F } }, { move: B }, 2.6, k === 'a' ? { dump: 'jog180', every: 5, max: 24 } : {});
  }
  R.jogArc = turnScenario('jogging, steady 60 deg/s', at, { sec: 1.2, input: { move: F } }, { move: F }, 4.0, { spin: -60 / DEG, dump: 'jogarc', every: 6, max: 16 });
  R.sprint90 = turnScenario('sprinting, 90', at, { sec: 1.6, input: { move: F, sprint: true } }, { move: L90, sprint: true }, 2.6);
  R.sprint180 = turnScenario('sprinting, 180', at, { sec: 1.6, input: { move: F, sprint: true } }, { move: B, sprint: true }, 3.2, { dump: 'sprint180', every: 6, max: 24 });
  // --- what a turn has to look like
  const during = (T, total) => T.steps.filter((x) => { const a = Math.abs(+x.slice(1)); return a > 8 && a < total - 4; }).length;
  for (const [k, T] of Object.entries(R)) {
    const n = `turn ${k}`;
    // the knees, turning or not: a knee points where its foot points (a hinge), never far out or in
    // against the pelvis, and it does not flick round (a thigh rolled about its own length by the solver)
    expect(T.kneeOut < 46 && T.kneeIn < 28, `${n}: the knees point ahead (thigh against the pelvis: ${T.kneeOut.toFixed(0)} deg out, ${T.kneeIn.toFixed(0)} in)`);
    expect(T.kneeTurn < 700, `${n}: a knee does not flick round (${T.kneeTurn.toFixed(0)} deg/s)`);
    expect(T.wrung < 30, `${n}: the foot points where its knee points (${T.wrung.toFixed(0)} deg apart)`);
    if (/^(walk|jog|sprint|idle)0$/.test(k)) { expect(T.kneeOut < 20 && T.kneeIn < 15, `${n}: straight ahead the knees point straight ahead (${T.kneeOut.toFixed(0)} deg out, ${T.kneeIn.toFixed(0)} in)`); continue; }   // (the straight runs are otherwise only there for comparison)
    // in stride the hips are not wound up: a foot that carries her is hardly turned in, the knees stay near the line she walks
    if (/^(walk(90|45|Arc)|jog|sprint)/.test(k)) expect(T.flatIn < 20 && T.kneeOut < 36 && T.kneeIn < 20, `${n}: turning in stride the legs are not wound up (carrying foot ${T.flatIn.toFixed(0)} deg toes in, knee ${T.kneeOut.toFixed(0)} out, ${T.kneeIn.toFixed(0)} in)`);
    expect(T.twist < 10 && T.pivot < 48, `${n}: a supporting foot does not twist on the ground with its heel down (${T.twist.toFixed(0)} deg; on its ball ${T.pivot.toFixed(0)})`);
    expect(T.slide < 3, `${n}: supporting feet do not slide (${T.slide.toFixed(1)} cm/s)`);
    expect(T.toeIn < LIMITS.hip.internal + 4 && T.toeOut < LIMITS.hip.external + 5, `${n}: the hips stay within their rotation (foot against the pelvis: ${T.toeIn.toFixed(0)} deg in, ${T.toeOut.toFixed(0)} out)`);
    expect(T.kneeSep > 0.07 && T.sep > 0.055, `${n}: the legs do not run into each other (knees ${(T.kneeSep * 100).toFixed(0)} cm apart at the closest, ankles ${(T.sep * 100).toFixed(0)})`);
    expect(T.knee < (/sprint/.test(k) ? 1450 : 1000) && T.headAcc < (/sprint/.test(k) ? 45 : 30), `${n}: no jerks (knee ${T.knee.toFixed(0)} deg/s, head ${T.headAcc.toFixed(0)} m/s2)`);
    expect(T.deep < 0.02, `${n}: the soles stay out of the ground (${(T.deep * 100).toFixed(1)} cm)`);
    if (/Arc/.test(k)) continue;
    expect(T.tDone !== null, `${n}: she gets round`);
    expect(T.head > 12 && T.head < 72, `${n}: the head turns first, as far as a neck goes (${T.head.toFixed(0)} deg ahead of the pelvis)`);
    expect(T.wMax < (/sprint/.test(k) ? 125 : /jog/.test(k) ? 135 : 195), `${n}: nobody spins round (peak ${T.wMax.toFixed(0)} deg/s)`);
    expect(T.aMax < 1000, `${n}: the turn builds up and eases out (${T.aMax.toFixed(0)} deg/s2)`);
  }
  const time = (k, lo, hi) => expect(R[k].tDone > lo && R[k].tDone < hi, `turn ${k}: takes as long as it takes a person (${R[k].tDone?.toFixed(2)} s, expected ${lo}-${hi})`);
  time('stand45', 0.3, 0.8); time('stand90', 0.5, 1.1); time('stand90r', 0.5, 1.1); time('stand180', 1.0, 1.9); time('stand180j', 1.0, 1.9);
  for (const k of ['a', 'b', 'c']) { time('walk90' + k, 0.6, 1.4); time('walk180' + k, 1.1, 2.2); }
  for (const k of ['a', 'b']) { time('jog90' + k, 0.6, 1.3); time('jog180' + k, 1.2, 2.4); }
  time('sprint90', 0.8, 1.6); time('sprint180', 1.4, 2.6);
  // on the spot it is done with steps, and without walking off before she has come round
  expect(during(R.stand90, 90) >= 1 && during(R.stand180, 180) >= 3 && during(R.stand180j, 180) >= 3, `turning on the spot is stepped round (${during(R.stand90, 90)} steps within 90 deg, ${during(R.stand180, 180)} within 180)`);
  expect(R.stand180.moved < 0.45 && R.stand90.moved < 0.45, `turning on the spot stays on the spot (moved ${R.stand90.moved.toFixed(2)} m in 90 deg, ${R.stand180.moved.toFixed(2)} m in 180)`);
  // a reversal in stride is a stop and a turn, not a wide loop; at a run she brakes for it and banks into bends
  expect(R.walk180a.slow < 0.4 && R.walk180a.far < 0.6, `walking back the way she came: she stops and turns (slowest ${R.walk180a.slow.toFixed(2)} m/s, ${R.walk180a.far.toFixed(2)} m wide)`);
  expect(R.jog180a.slow < 1.5 && R.jog180a.slow > 0.4 && R.jog180a.far > 0.5 && R.jog180a.far < 2.6, `reversal at a jog: she brakes into a tight loop (slowest ${R.jog180a.slow.toFixed(2)} m/s, ${R.jog180a.far.toFixed(2)} m wide)`);
  expect(R.jog90a.bank > 5 && R.jog90a.bank < 16 && R.jogArc.bank > 4 && R.sprint90.bank < 18, `leans into a bend at a run, but not like a motorbike (${R.jog90a.bank.toFixed(0)} deg at a jog, ${R.sprint90.bank.toFixed(0)} sprinting)`);
  expect(R.walk90a.bank < 6, `walking round a corner she stays upright (${R.walk90a.bank.toFixed(0)} deg)`);
  return R;
}
/** A short push of the stick from standing, then nothing: how does she come to rest? */
function tapScenario(name, move, sec) {
  const q = quiet; quiet = true;
  ch.teleport(20, 0, 20, 0); run(0.5); report('x'); formReport('x');
  run(sec, { move, walk: true }, { each: (ti) => { if (process.env.TAPDBG && name.includes(process.env.TAPDBG)) { const F = (side, sgn) => { const f = ch.feet[side]; return `${f.planted ? 'P' : '-'} lift ${f.lift.toFixed(2)} rel ${(adiff(f.hd, ch.yaw) * sgn * DEG).toFixed(0).padStart(3)}`; }; log(`   ${ti.toFixed(2)} yaw ${(ch.yaw * DEG).toFixed(0)} w ${(ch.yawRate * DEG).toFixed(0)} want ${(ch.turnWant * DEG).toFixed(0)} room ${(ch.legs.turnRoom(Math.sign(ch.turnErr)) * DEG).toFixed(0)} ph ${ch.phase.toFixed(2)} start ${ch.startFoot} | L ${F('left', 1)} | R ${F('right', -1)}`); } } });
  const yawT = ch.yaw;
  let settle = null, t = 0, late = 0;
  run(2.0, {}, { each: () => { t += DT; const air = ['left', 'right'].some((s) => !ch.feet[s].planted); if (air || Math.abs(ch.yawRate) > 0.02) settle = null; else settle ??= t; if (t > 1.8 && air) late++; } });
  report('x'); formReport('x');
  quiet = q;
  const pelvis = headingOf(axes('hips', restQ.hips).fwd);
  const rel = (side, sgn) => adiff(headingOf(axes(`${side}Foot`, restFootQ[side]).fwd), pelvis) * sgn * DEG;
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  const r = { turned: ch.yaw * DEG, after: (ch.yaw - yawT) * DEG, left: rel('left', 1), right: rel('right', -1), knees: wp('leftLowerLeg').distanceTo(wp('rightLowerLeg')), ankles: wp('leftFoot').distanceTo(wp('rightFoot')), settle, late };
  log(`tap  ${name.padEnd(26)} turned ${r.turned.toFixed(0)} deg (${r.after.toFixed(0)} of it after the stick was let go), at rest after ${settle === null ? '> 2' : settle.toFixed(2)} s | feet against the pelvis: left toes out ${r.left.toFixed(0)}, right ${r.right.toFixed(0)} deg | ankles ${(r.ankles * 100).toFixed(0)} cm apart, knees ${(r.knees * 100).toFixed(0)}`);
  return r;
}
function tapChecks() {
  const R = {};
  R.a = tapScenario('0.25 s to the left', [1, 0, 0], 0.25);
  R.b = tapScenario('0.5 s to the left', [1, 0, 0], 0.5);
  R.c = tapScenario('0.4 s to the right', [-1, 0, 0], 0.4);
  R.d = tapScenario('0.6 s back', [0, 0, -1], 0.6);
  R.e = tapScenario('0.9 s back', [0, 0, -1], 0.9);
  for (const [k, r] of Object.entries(R)) {
    expect(r.settle !== null && r.late === 0, `tap ${k}: she comes to rest (feet still in the air after 1.8 s: ${r.late} frames)`);
    expect(Math.min(r.left, r.right) > -12 && Math.max(r.left, r.right) < 40, `tap ${k}: she does not stay standing with a foot turned in or far out (left ${r.left.toFixed(0)}, right ${r.right.toFixed(0)} deg toes out)`);
    expect(r.knees > 0.1, `tap ${k}: knees apart at rest (${(r.knees * 100).toFixed(0)} cm)`);
  }
  return R;
}
// --- jumps, landings from a height, getting onto ledges with the hands
function movesChecks() {
  const wp = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
  const q = quiet;
  const jumpRun = (name, start, before, input, sec, dump) => {
    quiet = !process.env.MOVESV;
    ch.teleport(...start); run(0.5); if (before) run(before.sec, before.input);
    report('x'); formReport('x');
    const stand = wp('hips').y - ch.feetY, y0 = ch.feetY;
    const R = { apex: 0, air: 0, low: 9, landLow: 9, leave: null, back: null, hands: 9, v: 0, deep: 0, far: 0, squatT: null };
    const p0 = ch.position;
    let t = 0, landedAt = null, wasAir = false;
    run(sec, input, { dump: dump ? { name: dump, every: 3, max: 60 } : null, probe: false, each: () => {
      t += DT;
      const hips = wp('hips').y;
      if (ch.state === 'air') { wasAir = true; R.air += DT; R.apex = Math.max(R.apex, ch.feetY - y0); if (R.leave === null) R.leave = t; }
      else if (ch.state === 'ground' && !wasAir) R.low = Math.min(R.low, hips - ch.feetY);
      else if (ch.state === 'ground' && wasAir) {
        if (landedAt === null) { landedAt = t; R.v = ch.landed ?? 0; R.far = ch.position.distanceTo(p0); }
        const hh = hips - ch.feetY;
        if (hh < R.landLow) { R.landLow = hh; R.squatT = t - landedAt; }
        R.hands = Math.min(R.hands, wp('leftHand').y - ch.feetY, wp('rightHand').y - ch.feetY); R.tips = Math.min(R.tips ?? 9, wp('leftMiddleDistal').y - ch.feetY, wp('rightMiddleDistal').y - ch.feetY);
        if (R.back === null && t - landedAt > 0.15 && hh > stand - 0.04) R.back = t - landedAt;
        for (const side of ['left', 'right']) for (const c of Object.values(solePoints(side))) { const g = ch.groundAt(c.x, c.y + 0.3, c.z, 0.3, 0.9); if (g) R.deep = Math.max(R.deep, g.point.y - c.y); }
      }
    } });
    R.crouch = stand - R.low; R.squat = stand - R.landLow; R.stand = stand; R.end = ch.state;
    quiet = q;
    log(`move ${name.padEnd(30)} sinks ${(R.crouch * 100).toFixed(0)} cm and leaves the ground after ${R.leave?.toFixed(2)} s | ${R.air.toFixed(2)} s in the air, feet ${(R.apex * 100).toFixed(0)} cm up | lands at ${R.v.toFixed(1)} m/s, ${R.far.toFixed(2)} m away: the pelvis goes down ${(R.squat * 100).toFixed(0)} cm in ${R.squatT?.toFixed(2)} s, wrists down to ${(R.hands * 100).toFixed(0)} cm above the ground (fingers ${((R.tips ?? 9) * 100).toFixed(0)}), up again after ${R.back === null ? '> ' + sec : R.back.toFixed(2)} s | sole in the ground ${(R.deep * 100).toFixed(1)} cm`);
    return R;
  };
  const at = [20, 0, 20, 0];
  const J = {};
  J.stand = jumpRun('jump from standing', at, null, { jump: true }, 2.0, 'hop');
  J.run = jumpRun('jump at a jog', at, { sec: 1.2, input: { move: [0, 0, 1] } }, { move: [0, 0, 1], jump: true }, 1.6, 'runjump2');
  J.plat = jumpRun('walks off the 1.36 m platform', [-0.7, 1.36, 8.6, -Math.PI / 2], null, { move: [-1, 0, 0], walk: true }, 2.2, 'drop136');
  J.tower = jumpRun('runs off the 2.55 m tower', [-0.3, 2.55, 14.3, -Math.PI / 2], null, { move: [-1, 0, 0] }, 3.2, 'drop255run');
  J.towerJ = jumpRun('steps off the 2.55 m tower', [-1.0, 2.55, 14.3, -Math.PI / 2], null, { move: [-1, 0, 0], walk: true }, 3.6, 'drop255');
  expect(J.stand.apex > 0.3 && J.stand.apex < 0.6, `a jump from standing is one a person makes (${(J.stand.apex * 100).toFixed(0)} cm)`);
  expect(J.stand.crouch > 0.12 && J.stand.leave > 0.2, `she sinks and pushes off before a jump (${(J.stand.crouch * 100).toFixed(0)} cm, ${J.stand.leave?.toFixed(2)} s)`);
  expect(J.stand.squat > 0.06 && J.stand.squat < 0.25 && J.stand.hands > 0.4, `a small jump is landed with a dip of the knees (${(J.stand.squat * 100).toFixed(0)} cm)`);
  expect(J.plat.squat > 0.22 && J.plat.squat < 0.45, `a drop of 1.4 m is landed in a squat (${(J.plat.squat * 100).toFixed(0)} cm)`);
  expect(J.towerJ.squat > 0.4 && J.towerJ.tips < 0.05 && J.towerJ.tips > -0.03, `a drop of 2.5 m is landed in a deep squat with the hands on the ground (pelvis ${(J.towerJ.squat * 100).toFixed(0)} cm down, fingers ${(J.towerJ.tips * 100).toFixed(0)} cm above the ground)`);
  expect(J.towerJ.back !== null && J.towerJ.back > 0.6 && J.towerJ.back < 1.8, `... and she gets up again (${J.towerJ.back?.toFixed(2)} s)`);
  for (const [k, R] of Object.entries(J)) expect(R.deep < 0.03 && R.end === 'ground', `move ${k}: lands on her feet, on the ground (soles ${(R.deep * 100).toFixed(1)} cm in it, state ${R.end})`);

  // getting onto ledges: 0.75, 1.0, 1.25 m boxes (faces at x = -5.3) and the 1.8 m wall (face at x = -14.6)
  const climb = (name, start, move, h, dump) => {
    quiet = !process.env.MOVESV;
    ch.teleport(...start); run(0.4);
    run(0.3, { move }, { probe: false });
    const R = { started: false, t: 0, slide: 0, handGap: 9, low: 9, pelvisIn: 0, elbow: 0, knee: 0, hipFlex: 0, hipAbd: 0, hipRot: 0, wrist: 0, ankle: 0, kneeRate: 0, elbowRate: 0 };
    const ang = (a, b, c) => Math.acos(clamp1(a.clone().sub(b).normalize().dot(c.clone().sub(b).normalize()))) * 57.3;
    // closest distance between two segments (limbs as capsules: an arm may not pass through a leg)
    const segDist = (p1, q1, p2, q2) => {
      const d1 = q1.clone().sub(p1), d2 = q2.clone().sub(p2), r = p1.clone().sub(p2);
      const a = d1.dot(d1), e = d2.dot(d2), f = d2.dot(r), c = d1.dot(r), b = d1.dot(d2), den = a * e - b * b;
      let sN = den > 1e-9 ? clamp1((b * f - c * e) / den) : 0; sN = Math.max(0, sN);
      let tN = (b * sN + f) / e;
      if (tN < 0) { tN = 0; sN = Math.max(0, Math.min(1, -c / a)); } else if (tN > 1) { tN = 1; sN = Math.max(0, Math.min(1, (b - c) / a)); }
      return p1.clone().addScaledVector(d1, sN).distanceTo(p2.clone().addScaledVector(d2, tN));
    };
    R.gap = 9;
    const prevA = {};
    let hand0 = null, t = 0;
    run(0.05, { move }, { jumpAt: 0.01, probe: false });
    run(4.0, {}, { probe: false, dump: dump ? { name: dump, every: 6, max: 40 } : null, each: () => {
      t += DT;
      if (ch.state === 'climb') {
        R.started = true; R.t = t;
        const M = ch.moves.mantle;
        // arms against legs: the surfaces of the limbs (radii of thigh 6.5, shin 4.5, upper arm 4, forearm 3.5, hand 3 cm)
        // (from the moment the hands are on the edge: before that she is still walking up, arms by her sides)
        if (M.t > M.T1) for (const as of ['left', 'right']) for (const ls of ['left', 'right']) {
          const arm = [[wp(`${as}UpperArm`), wp(`${as}LowerArm`), 0.04], [wp(`${as}LowerArm`), wp(`${as}Hand`), 0.035], [wp(`${as}Hand`), wp(`${as}MiddleDistal`), 0.03]];
          const leg = [[wp(`${ls}UpperLeg`).lerp(wp(`${ls}LowerLeg`), 0.25), wp(`${ls}LowerLeg`), 0.065], [wp(`${ls}LowerLeg`), wp(`${ls}Foot`), 0.045]];
          for (const [a1, a2, ra] of arm) for (const [l1, l2, rl] of leg) {
            const g = segDist(a1, a2, l1, l2) - ra - rl;
            if (g < R.gap) { R.gap = g; R.gapAt = `${M.t.toFixed(2)} (T2 ${M.T2.toFixed(2)}, T3 ${M.T3.toFixed(2)}, T3b ${M.T3b.toFixed(2)}) ${as} arm / ${ls} leg`; }
          }
        }
        // the joints, on the rendered skeleton: how far each is bent, against what a body does
        const hipsA = axes('hips', restQ.hips);
        for (const [side, sgn] of [['left', 1], ['right', -1]]) {
          const hip = wp(`${side}UpperLeg`), kn = wp(`${side}LowerLeg`), an = wp(`${side}Foot`);
          const flexK = 180 - ang(hip, kn, an);
          R.knee = Math.max(R.knee, flexK);
          const th = kn.clone().sub(hip).normalize();
          R.hipFlex = Math.max(R.hipFlex, Math.atan2(th.dot(hipsA.fwd), -th.dot(hipsA.up)) * 57.3);
          R.hipAbd = Math.max(R.hipAbd, Math.asin(clamp1(th.dot(hipsA.left) * sgn)) * 57.3);
          // the thigh turned about its own length: where the knee's hinge points against the pelvis, seen along the thigh
          const hingeT = axes(`${side}UpperLeg`, restQ[`${side}UpperLeg`]).left, ref = hipsA.left.clone().addScaledVector(th, -hipsA.left.dot(th));
          if (ref.length() > 0.3 && flexK > 25) { const hr = Math.acos(clamp1(hingeT.clone().addScaledVector(th, -hingeT.dot(th)).normalize().dot(ref.normalize()))) * 57.3; if (M.t > M.T3) R.hipRot = Math.max(R.hipRot, hr); if (process.env.MANTLEDBG && name.includes(process.env.MANTLEDBG)) log(`     ${M.t.toFixed(2)} [T2 ${M.T2.toFixed(2)} T3 ${M.T3.toFixed(2)} T3b ${M.T3b.toFixed(2)}] ${side} knee ${flexK.toFixed(0)} hipflex ${(Math.atan2(th.dot(hipsA.fwd), -th.dot(hipsA.up)) * 57.3).toFixed(0)} abd ${(Math.asin(clamp1(th.dot(hipsA.left) * sgn)) * 57.3).toFixed(0)} rot ${hr.toFixed(0)} | wrist-target ${(wp(side + 'Hand').distanceTo(ch.moves.mantlePoint([M.e + 0.02, M.h + 0.035, sgn * M.ls * 0.24])) * 100).toFixed(1)} cm`); }
          const el = wp(`${side}LowerArm`), wr = wp(`${side}Hand`), fi = wp(`${side}MiddleProximal`);
          R.wrist = Math.max(R.wrist, 180 - ang(el, wr, fi));
          const toe = wp(`${side}Toes`);
          R.ankle = Math.max(R.ankle, Math.abs(ang(kn, an, toe) - 105));
          const eb = 180 - ang(wp(`${side}UpperArm`), el, wr);
          const pa = prevA[side];
          if (pa) { R.kneeRate = Math.max(R.kneeRate, Math.abs(flexK - pa.k) / DT); const er = Math.abs(eb - pa.e) / DT; if (er > R.elbowRate) { R.elbowRate = er; R.elbowAt = `${M.t.toFixed(2)} of T1 ${M.T1.toFixed(2)} T2 ${M.T2.toFixed(2)} T3 ${M.T3.toFixed(2)} ${side} ${pa.e.toFixed(0)}->${eb.toFixed(0)}`; } }
          prevA[side] = { k: flexK, e: eb };
        }
        if (M && M.t > M.T2 && M.t < M.T3 - 0.06) {       // carried by the arms: the hands stay where they were put
          // (the hand on the side of the leg that is thrown up is moved out of its way; the other one carries her)
          const hl = wp(M.lead === 'right' ? 'leftHand' : 'rightHand');
          if (hand0) R.slide = Math.max(R.slide, hl.distanceTo(hand0)); else hand0 = hl;
          R.handGap = Math.min(R.handGap, hl.y - M.ledge.top);
        }
      }
    } });
    R.y = ch.feetY; R.end = ch.state;
    quiet = q;
    log(`move ${name.padEnd(30)} ${R.started ? `on top after ${R.t.toFixed(2)} s` : 'did not start'}, y ${R.y.toFixed(2)} | the hand that carries her moves ${(R.slide * 100).toFixed(1)} cm on the edge, wrists ${(R.handGap * 100).toFixed(1)} cm above it | joints at their most: knee ${R.knee.toFixed(0)} deg (${R.kneeRate.toFixed(0)} deg/s), hip flexed ${R.hipFlex.toFixed(0)}, out ${R.hipAbd.toFixed(0)}, thigh turned ${R.hipRot.toFixed(0)} (once the knee is down), wrist ${R.wrist.toFixed(0)}, ankle ${R.ankle.toFixed(0)} from its rest angle, elbow ${R.elbowRate.toFixed(0)} deg/s${process.env.MOVESV ? ' at ' + R.elbowAt : ''} | arms and legs ${(R.gap * 100).toFixed(1)} cm apart at the closest${R.gap < 0 ? ' at ' + R.gapAt : ''}`);
    expect(R.gap > -0.04, `${name}: no arm passes through a leg (${(-R.gap * 100).toFixed(1)} cm inside each other at ${R.gapAt})`);      // (as near as her hands hang against her thighs when she stands: the same capsules give -4 cm there)
    expect(R.knee < 152 && R.hipFlex < 130 && R.hipAbd < 70 && R.hipRot < 50 && R.wrist < 95 && R.ankle < 50, `${name}: no joint is bent further than a body bends (knee ${R.knee.toFixed(0)}, hip ${R.hipFlex.toFixed(0)} / ${R.hipAbd.toFixed(0)} / ${R.hipRot.toFixed(0)}, wrist ${R.wrist.toFixed(0)}, ankle ${R.ankle.toFixed(0)})`);
    expect(R.started && Math.abs(R.y - h) < 0.06 && R.end === 'ground', `${name}: she gets on top (y ${R.y.toFixed(2)}, state ${R.end})`);
    expect(R.slide < 0.03 && R.handGap > -0.01 && R.handGap < 0.09, `${name}: the hands stay on the edge (moved ${(R.slide * 100).toFixed(1)} cm, wrists ${(R.handGap * 100).toFixed(1)} cm above it)`);
    return R;
  };
  climb('onto 0.75 m', [-4.5, 0, 1.4, -Math.PI / 2], [-1, 0, 0], 0.75, 'mantle075');
  climb('onto 1.0 m', [-4.5, 0, 3.8, -Math.PI / 2], [-1, 0, 0], 1.0, 'mantle100');
  climb('onto 1.25 m', [-4.5, 0, 6.2, -Math.PI / 2], [-1, 0, 0], 1.25, 'mantle125');
  climb('onto the 1.8 m wall', [-15.4, 0, 3, Math.PI / 2], [1, 0, 0], 1.8, 'mantle180');
}
if (process.env.ONLY === 'moves') { movesChecks(); finish(); }
if (process.env.ONLY === 'turns') { turnChecks(); tapChecks(); finish(); }
if (process.env.ONLY === 'taps') { tapChecks(); finish(); }

// browser-like timing first: the first frame is 0 s long (THREE.Clock), then frame times jitter.
// The legs must really step: regression test for "she slides without moving her feet".
{
  let lo = 1e9, hi = -1e9;
  const dts = [0, ...Array.from({ length: 300 }, (_, i) => 1 / 120 + (i % 3) * 0.002), 0, 0.2, 1e-7];
  for (const dt of dts) {
    ch.input.move.set(1, 0, 0);
    ch.step(dt); avatar.update(dt); scene.updateMatrixWorld(true);
    const d = H.getRawBoneNode('leftFoot').getWorldPosition(new THREE.Vector3()).x - H.getRawBoneNode('rightFoot').getWorldPosition(new THREE.Vector3()).x;
    if (ch.speed > 2.5) { lo = Math.min(lo, d); hi = Math.max(hi, d); }
  }
  const finite = [ch.speed, ch.phase, ch.lean.roll, ch.lean.pitch, ch.pelvis, ...Object.values(ch.weights)].every(Number.isFinite);
  console.log('browser-like timing'.padEnd(26), `leg swing while jogging ${(hi - lo).toFixed(2)} m, state finite: ${finite}`);
  expect(finite, 'no NaN/Infinity in the animation state');
  expect(hi - lo > 1.0, `legs step while jogging (swing ${(hi - lo).toFixed(2)} m)`);
  ch.input.move.set(0, 0, 0);
  ch.teleport(0, 0, 0);
}
run(1.0, {}, { dump: { name: 'idle', every: 59, max: 1 } }); report('idle'); standReport('flat ground');
{ run(2.0, { move: [0, 0, 1], walk: true }, { dump: { name: 'walk', every: 9, max: 30 } }); const r = report('walk 2s', `speed ${ch.speed.toFixed(2)}`); expect(Math.abs(ch.speed - TUNING.walk) < 0.15, 'walk speed'); expect(r.slide < 6, `planted feet do not slide when walking (${r.slide.toFixed(1)} cm/s)`); formReport('walk'); { const a = armReport('walk'); expect(a.min > 0.02, `arms stay clear of the body when walking (${(a.min * 100).toFixed(1)} cm)`); } }
ch.teleport(0, 0, 0, Math.PI / 2); run(0.2);
run(1.5, { move: [1, 0, 0] }, { dump: { name: 'jog', every: 6, max: 30 } }); report('jog', `speed ${ch.speed.toFixed(2)}`); expect(Math.abs(ch.speed - TUNING.jog) < 0.25, 'jog speed'); formReport('jog'); { const a = armReport('jog'); expect(a.min > 0.012, `arms stay clear of the body when jogging (${(a.min * 100).toFixed(1)} cm)`); }
ch.teleport(-25, 0, 22, Math.PI / 2); run(0.2);
run(0.9, { move: [1, 0, 0], sprint: true }); report('sprint (start)'); formReport('sprint start'); armReport('sprint start');
run(1.2, { move: [1, 0, 0], sprint: true }, { dump: { name: 'sprint', every: 4, max: 10 } }); report('sprint', `speed ${ch.speed.toFixed(2)}`); expect(Math.abs(ch.speed - TUNING.sprint) < 0.3, 'sprint speed'); formReport('sprint'); armReport('sprint');

// stairs: 8 steps of 0.17 m starting at z = 4
ch.teleport(0, 0, 3.0); run(0.3);
landings.length = 0;
run(6.5, { move: [0, 0, 1], walk: true }, { dump: { name: 'stairs', every: 7, max: 40 } }); report('stairs up (walk)'); formReport('stairs');
{
  // rhythm: on the flight every step takes one tread (0.32 m) and the feet land at the same depth on it
  const on = landings.filter((l) => l.z > 4.3 && l.z < 6.3);
  const adv = on.slice(1).map((l, i) => l.z - on[i].z), where = on.map((l) => ((l.z - 4) / 0.32) % 1);
  const spread = Math.max(...where) - Math.min(...where), moved = Math.max(...on.map((l) => l.moved));
  console.log(`   rhythm stairs           ${on.length} landings on the flight, steps of ${adv.map((a) => a.toFixed(2)).join(' ')} m (tread 0.32), ankle lands ${(Math.min(...where) * 32).toFixed(0)}-${(Math.max(...where) * 32).toFixed(0)} cm into the tread, planned spot moved by at most ${(moved * 100).toFixed(0)} cm`);
  expect(adv.every((a) => Math.abs(a - 0.32) < 0.07), `stairs: every step takes one tread (${adv.map((a) => a.toFixed(2)).join(' ')})`);
  expect(spread < 0.4, `stairs: feet land at the same depth on every tread (spread ${(spread * 32).toFixed(0)} cm)`);
} expect(Math.abs(ch.feetY - 1.36) < 0.05, 'reached the platform, y=' + ch.feetY.toFixed(2));
run(4.0, { move: [1, 0, 0.15] }); report('ramp down (jog)');
expect(ch.feetY < 0.1, 'came down the ramp, y=' + ch.feetY.toFixed(2));
// ... and down the same stairs
ch.teleport(0, 1.36, 7.6, Math.PI); run(0.3);
{
  let vmin = 0, lastY = null;
  run(4.4, { move: [0, 0, -1], walk: true }, { dump: { name: 'stairsdown', every: 7, max: 34 }, each: () => { const y = H.getRawBoneNode('head').getWorldPosition(new THREE.Vector3()).y; if (lastY !== null) vmin = Math.min(vmin, (y - lastY) / DT); lastY = y; } });
  const r = report('stairs down (walk)', `fastest drop of the head ${(-vmin).toFixed(2)} m/s`); formReport('stairs down');
  expect(ch.feetY < 0.05 && ch.state === 'ground', 'came down the stairs, y=' + ch.feetY.toFixed(2));
  expect(-vmin < 1.3, `walks down the stairs, does not fall down them (head drops at ${(-vmin).toFixed(2)} m/s)`);
  expect(r.badLand <= 1, `feet land on the treads going down (${r.badLand}/${r.land} on an edge)`);
}

// the bust: spring bones under a fitted jacket. It may move at a run, not swing about
{
  const find = (n) => { let r = null; avatar.vrm.scene.traverse((o) => { if (o.name === n) r = o; }); return r; };
  const tip = find('J_Sec_L_Bust2'), root = find('J_Sec_L_Bust1'), chest = H.getRawBoneNode('upperChest');
  if (tip && root) {
    for (const [name, input, limit] of [['jog', { move: [0, 0, 1] }, 14], ['sprint', { move: [0, 0, 1], sprint: true }, 16]]) {
      ch.teleport(20, 0, 20, 0); run(1.5, input, { probe: false });
      const lo = [9, 9, 9], hi = [-9, -9, -9]; let len = 0.05;
      run(2.5, input, { probe: false, each: () => {
        const d = chest.worldToLocal(tip.getWorldPosition(new THREE.Vector3())).sub(chest.worldToLocal(root.getWorldPosition(new THREE.Vector3())));
        len = d.length();
        for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], d.getComponent(k)); hi[k] = Math.max(hi[k], d.getComponent(k)); }
      } });
      const sw = [0, 1, 2].map((k) => ((hi[k] - lo[k]) / len) * 57.3);
      console.log(`bust (${name})`.padEnd(22), `swings ${sw[1].toFixed(1)} deg up and down, ${sw[0].toFixed(1)} sideways, ${sw[2].toFixed(1)} fore-aft`);
      expect(Math.max(...sw) < limit, `${name}: the bust does not swing about (${Math.max(...sw).toFixed(0)} deg)`);
    }
    report('x'); formReport('x');
  }
}
// jump
ch.teleport(0, 0, 0); run(0.4);
{
  let top = 0, low = 9, leave = null, tj = 0;
  const hipsY = () => H.getRawBoneNode('hips').getWorldPosition(new THREE.Vector3()).y;
  const stand = hipsY();
  let landLow = 9;
  run(1.5, { jump: true }, { each: () => { tj += DT; top = Math.max(top, ch.feetY); if (ch.state === 'ground' && leave === null) low = Math.min(low, hipsY()); if (ch.state === 'air' && leave === null) leave = tj; if (ch.state === 'ground' && leave !== null) landLow = Math.min(landLow, hipsY()); }, dump: { name: 'jump', every: 4, max: 16 } });
  report('jump', `apex ${top.toFixed(2)} m, crouch before take-off ${((stand - low) * 100).toFixed(0)} cm, leaves the ground after ${leave?.toFixed(2)} s, landing squat ${((stand - landLow) * 100).toFixed(0)} cm`);
  expect(stand - landLow < 0.22, `landing from a small jump is not a deep squat (${((stand - landLow) * 100).toFixed(0)} cm)`);
  expect(top > 0.3 && top < 0.6 && ch.state === 'ground', `jump apex / landing (${top.toFixed(2)} m)`);
  expect(stand - low > 0.08 && leave > 0.1, `she crouches before the jump (${((stand - low) * 100).toFixed(0)} cm, ${leave?.toFixed(2)} s)`);
}
// running jump: the legs must stay in line (no splits), the hands near the body
ch.teleport(0, 0, -30); run(1.0, { move: [0, 0, 1] });
{
  let spread = 0, hands = 0;
  run(0.75, { move: [0, 0, 1], jump: true }, { dump: { name: 'runjump', every: 5, max: 9 }, each: () => {
    if (ch.state !== 'air') return;
    const left = new THREE.Vector3(1, 0, 0).applyQuaternion(avatar.root.quaternion);
    const w = (n) => H.getRawBoneNode(n).getWorldPosition(new THREE.Vector3());
    spread = Math.max(spread, Math.abs(w('leftFoot').sub(w('rightFoot')).dot(left)));
    const chest = w('upperChest');
    hands = Math.max(hands, w('leftHand').distanceTo(chest), w('rightHand').distanceTo(chest));
  } });
  report('running jump', `feet apart sideways max ${(spread * 100).toFixed(0)} cm, hand to chest max ${(hands * 100).toFixed(0)} cm`);
  expect(spread < 0.3, `legs stay in line in the jump (${(spread * 100).toFixed(0)} cm apart)`);
}

// roll
ch.teleport(0, 0, 0); run(0.4);
const z0 = ch.position.z; run(1.6, { roll: true }, { each: (t) => { if (process.env.DEBUG_ROLL && Math.round(t * 60) % 6 === 0) console.log('   roll', t.toFixed(2), ch.state, ch.rollS?.t.toFixed(2), ch.position.z.toFixed(2), ch.rollS?.grounded); } }); 0 && run(0, {}, { dump: { name: 'roll', every: 9, max: 8 } }); report('roll', `travelled ${(ch.position.z - z0).toFixed(2)} m`); expect(Math.abs(ch.position.z - z0 - TUNING.rollDistance) < 0.3, 'roll distance');

// ledges: boxes of 0.5 / 0.75 / 1.0 / 1.25 m at x = -6.5 (faces at x = -5.3), z = -1 + i * 2.4
// a low ledge is stepped onto without any key
ch.teleport(-4.3, 0, -1, -Math.PI / 2); run(0.3);
run(0.9, { move: [-1, 0, 0], walk: true }, { probe: false, dump: { name: 'stepup', every: 5, max: 4 } });
{
  let seen = ch.state === 'step';
  run(1.3, { move: [-1, 0, 0], walk: true }, { probe: false, dump: { name: 'stepup', every: 5, max: 20 }, each: () => { seen ||= ch.state === 'step'; } });
  report('step onto 0.5 m'); expect(seen && Math.abs(ch.feetY - 0.5) < 0.06 && ch.state === 'ground', `stepped onto the 0.5 m ledge by herself, y=${ch.feetY.toFixed(2)} state=${ch.state} step seen=${seen}`);
}
// higher ledges: Space climbs at once ...
for (const [i, h] of [[1, 0.75], [2, 1.0], [3, 1.25]]) {
  ch.teleport(-4.3, 0, -1 + i * 2.4, -Math.PI / 2); run(0.3);
  run(0.45, { move: [-1, 0, 0] }, { jumpAt: 0.3, probe: false });
  expect(ch.state === 'climb', `climb of ${h} m started (state=${ch.state})`);
  run(3.2, {}, { dump: h === 1.0 ? { name: `climb${h}`, every: 14, max: 14 } : null, probe: false });
  report(`climb ${h} m`); expect(Math.abs(ch.feetY - h) < 0.06 && ch.state === 'ground', `on top of the ${h} m ledge, y=${ch.feetY.toFixed(2)} state=${ch.state}`);
}
// ... and without Space she climbs by herself after pushing against the ledge for a moment
ch.teleport(-4.3, 0, -1 + 2 * 2.4, -Math.PI / 2); run(0.3);
run(4.2, { move: [-1, 0, 0], walk: true }, { probe: false });
report('auto-climb 1 m'); expect(ch.feetY > 0.9, `climbed the 1 m ledge without Space, y=${ch.feetY.toFixed(2)}`);

// rubble and hills: the foot-placement test
ch.teleport(0, 0, -3.2, Math.PI); run(0.3);
{
  let stall = 0, worst = 0;
  run(6.5, { move: [0.15, 0, -1], walk: true }, { dump: { name: 'rubble', every: 45, max: 8 }, each: () => { stall = ch.speed < 0.25 && ch.state === 'ground' ? stall + DT : 0; worst = Math.max(worst, stall); } });
  report('rubble (walk)', `longest stall ${worst.toFixed(2)} s`);
  expect(worst < 0.3, `walks over the slabs without getting stuck (stalled ${worst.toFixed(2)} s)`);
} formReport('rubble walk');
ch.teleport(-2.5, 0, -4, Math.PI); run(0.3); run(2.6, { move: [0.2, 0, -1] }); report('rubble (jog)');
ch.teleport(6.5, 0.3, -2, Math.PI / 2); run(0.5);
run(8, { move: [1, 0, 0.25], walk: true }, { dump: { name: 'hills', every: 60, max: 8 } }); report('hills (walk)'); formReport('hills walk');
run(3, { move: [-1, 0, -0.4] }); report('hills (jog back)');
// slopes at z < -12.5: 12 deg (x=-4), 25 deg (x=-0.8), 52 deg (x=2.4, too steep)
for (const [x, deg, can] of [[-4, 12, true], [-0.8, 25, true], [2.4, 52, false]]) {
  ch.teleport(x, 0, -11.6, Math.PI); run(0.3); run(1.9, { move: [0, 0, -1] }, { dump: deg === 25 ? { name: 'slope', every: 12, max: 8 } : null });
  const r = report(`slope ${deg} deg`); formReport(`slope ${deg}`);
  if (can) expect(r.deep < 0.02, `sole stays above the ${deg} deg slope (deepest ${(r.deep * 100).toFixed(1)} cm)`);
  expect(can ? ch.feetY > 0.4 : ch.feetY < 0.6, `slope ${deg}: y=${ch.feetY.toFixed(2)}`);
}
// across the slopes: the ground falls away to one side
for (const [x, deg] of [[-4, 12], [-0.8, 25]]) {
  const t = Math.tan((deg * Math.PI) / 180);
  ch.teleport(x - 1.2, 2 * t, -14.5, Math.PI / 2); run(0.4);
  run(1.9, { move: [1, 0, 0], walk: true }, { dump: { name: `traverse${deg}`, every: 9, max: 10 } });
  report(`across the ${deg} deg slope`); formReport(`traverse ${deg}`);
  ch.teleport(x, 2 * t, -14.5, -Math.PI / 2); run(0.8, {}, { probe: false }); motionReset(); run(1.2, {}, { dump: { name: `stand${deg}`, every: 60, max: 1 } });
  report(`standing across ${deg} deg`);
  { const r = standReport(`across ${deg} deg`, 'right'); if (deg === 25) expect(r.feet.right.edge !== 'flat' && Math.abs(r.feet.right.roll) < deg - 5, `across 25 deg: the uphill foot stands on its edge instead of rolling over (${r.feet.right.edge}, ${r.feet.right.roll.toFixed(0)} deg)`); }
  // ... and facing up and down the slope
  for (const [label, yaw] of [['facing up', Math.PI], ['facing down', 0]]) {
    ch.teleport(x, 2 * t, -14.5, yaw); run(0.8, {}, { probe: false }); motionReset(); run(1.2, {}, { dump: deg === 25 ? { name: `stand${label.split(' ')[1]}${deg}`, every: 60, max: 1 } : null });
    report(`standing ${label} ${deg} deg`); standReport(`${label} ${deg}`);
  }
}
// kerbs of 10 and 25 cm across her path (x 5..11, z = -12 and -13.5): she must not stop in front of them
for (const [label, input] of [['walk', { move: [0, 0, -1], walk: true }], ['jog', { move: [0, 0, -1] }]]) {
  ch.teleport(8, 0, -10.6, Math.PI); run(0.6, input);
  let slowest = 9;
  run(label === 'walk' ? 3.2 : 1.4, input, { each: () => { if (ch.position.z < -11.6 && ch.position.z > -13.9) slowest = Math.min(slowest, ch.speed); }, dump: label === 'walk' ? { name: 'kerb', every: 8, max: 26 } : null });
  report(`kerbs 10+25 cm (${label})`, `slowest ${slowest.toFixed(2)} m/s`);
  expect(ch.position.z < -14 && slowest > 0.45 * (label === 'walk' ? TUNING.walk : TUNING.jog), `${label}s over the kerbs without stopping (z=${ch.position.z.toFixed(2)}, slowest ${slowest.toFixed(2)})`);
}
// turns: on the spot, in stride and at a run
turnChecks(); tapChecks(); movesChecks();
// --- the same obstacles met at other moments of the stride. Where a foot comes down depends on the
//     phase she arrives with, so one run proves little: every course is repeated from start points
//     7 cm apart and the worst figures of all runs are reported
{
  const sweep = (name, start, input, sec, limits) => {
    if (process.env.SWEEPONLY && !name.includes(process.env.SWEEPONLY)) return null;
    const worst = { deep: 0, bad: 0, land: 0, slide: 0, knee: 0, ankle: 0, head: 0, float: 0, stall: 0 };
    const N = 6;
    for (let i = 0; i < N; i++) {
      quiet = !process.env.SWEEPV;
      ch.teleport(...start(i * 0.07 + +(process.env.SWEEPOFF ?? 0))); run(0.3); report('x');
      let stall = 0;
      run(sec, input, { each: () => { stall = ch.speed < 0.2 && ch.state === 'ground' ? stall + DT : 0; worst.stall = Math.max(worst.stall, stall); } });
      const f0 = frame - Math.round(sec / DT);
      const r = report('x'); formReport('x');
      quiet = false;
      if (process.env.SWEEP && (r.deep > limits.deep || (r.motion && (r.motion.knee > limits.knee || r.motion.head > limits.head)))) log(`      run ${i} (frames ${f0}..${frame}): deep ${(r.deep * 100).toFixed(1)} knee ${r.motion?.knee.toFixed(0)} head ${r.motion?.head.toFixed(0)} | ${r.worst}`);
      worst.deep = Math.max(worst.deep, r.deep); worst.bad += r.badLand; worst.land += r.land; worst.slide = Math.max(worst.slide, r.slide);
      if (r.motion) { worst.knee = Math.max(worst.knee, r.motion.knee); worst.ankle = Math.max(worst.ankle, r.motion.ankle); worst.head = Math.max(worst.head, r.motion.head); }
      worst.float = Math.max(worst.float, r.joint.floatN / Math.max(1, r.joint.standN));
    }
    console.log(`sweep ${name.padEnd(20)} ${N} runs: sole below surface max ${(worst.deep * 100).toFixed(1)}cm, landings on an edge ${worst.bad}/${worst.land}, planted-foot slide max ${worst.slide.toFixed(1)}cm/s, knee up to ${worst.knee.toFixed(0)} deg/s, ankle accel ${worst.ankle.toFixed(0)}, head accel ${worst.head.toFixed(0)} m/s2, supporting foot in the air ${(worst.float * 100).toFixed(0)}%, longest stall ${worst.stall.toFixed(2)} s`);
    expect(worst.deep < limits.deep, `${name} (any phase): the sole stays out of the ground (${(worst.deep * 100).toFixed(1)} cm)`);
    expect(worst.bad <= worst.land * limits.bad, `${name} (any phase): feet are put down where the sole is carried (${worst.bad}/${worst.land} on an edge)`);
    expect(worst.knee < limits.knee, `${name} (any phase): no jerks in the knees (${worst.knee.toFixed(0)} deg/s)`);
    expect(worst.head < limits.head, `${name} (any phase): no jolts of the head (${worst.head.toFixed(0)} m/s2)`);
    expect(worst.stall < 0.3, `${name} (any phase): does not get stuck (${worst.stall.toFixed(2)} s)`);
    return worst;
  };
  const walk = (m) => ({ move: m, walk: true });
  sweep('flat (walk)', (d) => [-30, 0, 30 + d, 0], walk([0, 0, 1]), 2.5, { deep: 0.01, bad: 0, knee: 700, head: 15 });
  sweep('stairs up (walk)', (d) => [0, 0, 3.0 + d, 0], walk([0, 0, 1]), 5.5, { deep: 0.02, bad: 0.1, knee: 1500, head: 45 });
  sweep('stairs down (walk)', (d) => [0, 1.36, 7.6 - d, Math.PI], walk([0, 0, -1]), 4.4, { deep: 0.02, bad: 0.1, knee: 1500, head: 45 });
  sweep('stairs up (jog)', (d) => [0, 0, 2.6 + d, 0], { move: [0, 0, 1] }, 2.6, { deep: 0.02, bad: 0.15, knee: 1900, head: 60 });      // (two treads a stride: the trailing leg is snatched up)
  sweep('kerbs (walk)', (d) => [8, 0, -10.6 - d, Math.PI], walk([0, 0, -1]), 3.6, { deep: 0.02, bad: 0.1, knee: 1500, head: 45 });
  sweep('rubble (walk)', (d) => [0, 0, -3.2 - d, Math.PI], walk([0.15, 0, -1]), 6.3, { deep: 0.08, bad: 0.1, knee: 1500, head: 50 });     // (the corner of a slab in a 40 cm stack may graze the sole for a few frames)
  sweep('rubble (jog)', (d) => [-2.5, 0, -4 - d, Math.PI], { move: [0.2, 0, -1] }, 2.6, { deep: 0.07, bad: 0.2, knee: 1900, head: 60 });
  sweep('slope 25 up (walk)', (d) => [-0.8, 0, -11.6 - d, Math.PI], walk([0, 0, -1]), 3.0, { deep: 0.02, bad: 0.1, knee: 1500, head: 45 });
  sweep('across 25 (walk)', (d) => [-2.0 + d, 2 * Math.tan((25 * Math.PI) / 180), -14.5, Math.PI / 2], walk([1, 0, 0]), 1.6, { deep: 0.02, bad: 0.1, knee: 1200, head: 30 });
  sweep('hills (walk)', (d) => [6.5, 0.3, -2 + d, Math.PI / 2], walk([1, 0, 0.25]), 7, { deep: 0.02, bad: 0.1, knee: 1500, head: 60 });
}
function finish() {
if (dump) {
  const flip = new THREE.Matrix4().makeRotationY(Math.PI);
  dump.world = world.desc.boxes.filter((b) => !b.dynamic).map((b) => flip.clone().multiply(new THREE.Matrix4().compose(new THREE.Vector3(...b.p), new THREE.Quaternion(...(b.q ?? [0, 0, 0, 1])), new THREE.Vector3(...b.s))).transpose().toArray().map((x) => +x.toFixed(4)));
  const out = { rest: dump.rest, world: dump.world, order: dump.order, ...dump.frames };
  fs.writeFileSync(process.argv[2], JSON.stringify(out));
  console.log('dumped', dump.order.length, 'frames');
}
  console.log(ok ? 'ALL OK' : 'SOME CHECKS FAILED');
  process.exit(ok ? 0 : 1);
}
finish();

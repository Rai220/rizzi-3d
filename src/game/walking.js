// Footprints live in world space. The ankle is free to roll over a stationary
// heel or toe joint. Only the swinging leg gets a new footprint.
import * as THREE from 'three';
import { arm, torso } from '../rig.js';

const { clamp, lerp } = THREE.MathUtils;
const up = new THREE.Vector3(0, 1, 0);
const sides = ['left', 'right'];
const angle = a => Math.atan2(Math.sin(a), Math.cos(a));
const smooth = (a, b, x) => THREE.MathUtils.smoothstep(x, a, b);
const wrap = x => x - Math.floor(x);
const TAU = 2 * Math.PI;
const OFF = 0.596; // toe-off, measured from heel strike
const TOE_H = 0.039, BALL = 0.0975, HEEL = -0.04;
const direction = yaw => new THREE.Vector3(Math.sin(yaw), 0, Math.cos(yaw));
const offset = (p, yaw, out, ahead) => new THREE.Vector3(
  p.x + Math.cos(yaw) * out + Math.sin(yaw) * ahead, p.y,
  p.z - Math.sin(yaw) * out + Math.cos(yaw) * ahead,
);

export class Walking {
  constructor(ch) {
    this.ch = ch;
    this.reset();
  }

  reset() {
    this.active = false;
    this.fadeOut = 0;
    this.drive = this.weight = this.phase = 0;
    this.idleTime = 0;
    this.resting = false;
    this.feet = {};
  }

  shiftSupport(dx, dy, dz) {
    if (!this.active) return;
    const delta = new THREE.Vector3(dx, dy, dz);
    this.height += dy;
    for (const side of sides) {
      const foot = this.feet[side];
      foot.anchor.add(delta);
      if (foot.swing) {
        foot.swing.p.add(delta);
        foot.swing.path.destination.add(delta);
        foot.swing.path.peak += dy;
      }
    }
  }

  // Enter on the side of the requested turn. In particular a short tap
  // should complete the step already in flight before returning to idle.
  advance(dt, cycle) {
    const ch = this.ch;
    const stick = ch.input.move.length();
    const slow = ch._lowCap || ch.carried || ch.stairHold > 0 || ch.input.walk || (!ch.input.sprint && stick < 0.6);
    const allowed = ch.state === 'ground' && !ch.dancing && !ch.prep && !ch.moves.land &&
      ch.beamW < 0.05 && ch.pushW2 < 0.08 &&
      ch.waterDepth < 0.04 && ch.speed < 1.79;
    const walking = slow && (stick > 0.04 || this.active || ch.input.crouch);
    if (!allowed || !walking) {
      if (this.active) this.release();
      return false;
    }
    const stopped = !stick && ch.speed < 0.13 && Math.abs(ch.yawRate) < 0.3;
    this.idleTime = stopped ? this.idleTime + dt : 0;
    this.cycle = clamp(cycle, ch.tread && !ch.input.walk ? 0.51 : 0.68, 1.18);
    if (!this.active) {
      const joining = ch.speed > 0.32;
      const phase = wrap(ch.phase - 0.035);
      // When braking from a run, wait for the next support instead of
      // planting a leg that is still folded behind the knee.
      if (joining && phase % 0.5 > 0.094) return false;
      if (joining) ch.legs.handover();
      this.fadeOut = 0;
      this.active = true;
      this.weight = 0;
      this.speed = ch.speed;
      this.height = null;
      this.velocityY = 0;
      this.resting = stopped;
      this.phase = stopped ? 0.08 : joining ? Math.floor(phase * 2) * 0.5 + 0.113
        : ch.turnErr > 0.3 ? 0.685 : 0.185;
      this.start();
    }
    this.weight = Math.min(1, this.weight + dt * 3.3);
    if (this.resting && !stopped) {
      this.resting = false;
      this.phase = Math.abs(ch.turnErr) > 0.3 ? (ch.turnErr > 0 ? 0.685 : 0.185) : this.phase;
      for (const side of sides) {
        const f = this.feet[side];
        f.initial = true; f.strike = f.roll = f.pivot = 0;
      }
      this.weight = 0;
    }
    this.speed = lerp(this.speed, ch.speed, 1 - Math.exp(-dt * 14));
    const speed = this.speed;
    this.stride = Math.min(speed * this.cycle, 1.25);
    this.motion = smooth(0, 0.75, Math.max(speed, Math.abs(ch.yawRate) * 0.42));
    this.drive = smooth(0.08, 1.14, speed) * smooth(0, 1, this.weight);
    const prev = this.phase;
    if (!this.resting) {
      // Acceleration out of a turn can outrun the time-based clock. End
      // stance in time for the ankle to follow, before the leg locks.
      let rate = 1 / this.cycle;
      const fwd = direction(ch.yaw);
      for (const side of sides) {
        const foot = this.feet[side];
        if (foot.swing) continue;
        const u = wrap(prev + (side === 'right' ? 0.5 : 0));
        const back = ch.avatar.root.position.clone().sub(foot.anchor).dot(fwd);
        const late = (back + 0.29) / 1.17 - u;
        rate += clamp(late * 8, 0, 0.75) * smooth(0.035, 0.19, back);
      }
      this.phase = wrap(prev + dt * rate);
      if (stopped && wrap(this.phase * 2) >= 0.145 && wrap(prev * 2) < 0.145) {
        const p = ch.avatar.root.position;
        const settled = sides.every(s => {
          const foot = this.feet[s];
          const rel = angle(foot.hd - ch.yaw) * foot.sign;
          return rel > -0.10 && rel < 0.42 && Math.hypot(foot.anchor.x - p.x, foot.anchor.z - p.z) < 0.182;
        });
        if (settled || this.idleTime > 0.64) {
          this.resting = true;
          this.phase = this.phase > 0.5 ? 0.58 : 0.08;
        }
      }
    }
    ch.phase = wrap(this.phase + 0.035);
    ch.cycleTime = this.cycle;
    return true;
  }

  start() {
    const ch = this.ch;
    if (ch.feet.left.seen) this.height = ch.avatar.bone('hips').getWorldPosition(new THREE.Vector3()).y;
    for (const side of sides) {
      const sign = side === 'left' ? 1 : -1;
      const f = ch.feet[side];
      const a = f.seen ? ch.avatar.bone(side + 'Foot').getWorldPosition(new THREE.Vector3()) : offset(ch.avatar.root.position, ch.yaw, sign * 0.064, -0.03);
      const ground = ch.groundAt(a.x, ch.visY, a.z);
      const hd = ch.yaw + sign * 0.078;
      const anchor = a.clone().setY(ground?.point.y ?? ch.visY);
      this.feet[side] = { sign, anchor, hd, normal: new THREE.Vector3().copy(ground?.n ?? up),
        initial: true, swing: null, strike: 0, roll: 0, pivot: 0 };
    }
  }

  release() {
    const ch = this.ch;
    if (ch.state === 'ground') ch.legs.handover();
    for (const side of sides) {
      const f = ch.feet[side];
      // Carry a contact, including a heel that has just touched down,
      // across the change of solver. Its world position must not blend
      // towards the position in a different motion capture.
      if (f.transfer && (f.planted || (f.plan?.u > 0.9 && f.lift < 0.025))) {
        f.adopt = { x: f.previous.x, z: f.previous.z, hd: f.hd };
        f.transfer.v.x = f.transfer.v.z = 0;
      }
      f.planted = false;
      f.off.set(0, 0, 0);
      f.init = f.seen = false;
      f.sole = null;
      f.rearm = 0;
      f.plan = null;
    }
    this.active = false;
    this.fadeOut = ch.state === 'ground' ? 0.16 : 0;
  }

  fade(dt) {
    this.fadeOut = Math.max(0, this.fadeOut - dt);
    if (this.fadeOut > 0 && !this.active) {
      this.phase = this.ch.phase - 0.035;
      this.pose(smooth(0, 0.16, this.fadeOut));
    }
  }

  // Keep the original captured torso and arm motion, but centre the pelvis
  // between the hip sockets and let the arms counter the opposite strides.
  pose(weight = 1) {
    const ch = this.ch, a = ch.avatar;
    const crouch = ch.weights.crouch_idle + ch.weights.crouch_walk;
    const w = this.drive * weight * (1 - crouch);
    const t = this.phase * TAU;
    const reach = Math.cos(t - 0.12), wave = Math.sin(t);
    const hips = a.bone('hips');
    hips.position.x = lerp(hips.position.x, ch.v0sign * 0.023 * wave, w * 0.85);
    // The crouch clip was authored with the pelvis 27 cm behind its
    // root. Keep it over the supporting heel as she stands back up.
    hips.position.z = lerp(hips.position.z * (1 - 0.35 * crouch), ch.v0sign * 0.016, w * 0.83);
    a.blendBone('hips', torso(0.043, -0.082 * reach, -0.045 * wave), w * 0.84);
    a.blendBone('spine', torso(0.044, 0.05 * reach, 0.025 * wave), w * 0.7);
    a.blendBone('chest', torso(0.035, 0.065 * reach, 0.028 * wave), w * 0.7);
    a.addBone('neck', torso(-0.056 * w - 0.12 * crouch, -0.036 * reach * w));
    a.addBone('head', torso(-0.087 * w - 0.18 * crouch, -0.032 * reach * w));
    if (ch.carried) return;
    for (const side of sides) {
      const sign = this.feet[side].sign;
      const swing = -sign * Math.cos(t - 0.07);
      const pose = arm(side, {
        down: 1.475 + 0.025 * swing, fwd: -0.135 + 0.32 * swing,
        bend: 0.31 + 0.075 * swing + 0.04 * sign * wave, twist: -0.07, ftwist: 0.1,
      });
      for (const [name, q] of Object.entries(pose)) a.blendBone(name, q, 0.72 * w);
    }
  }

  // Test a slightly larger outline than the boot. A centre ray misses a
  // tilted neighbour sticking up under just one corner of the heel.
  support(p, hd, sign) {
    const ch = this.ch;
    const d = direction(hd);
    const floor = ch.legs.foothold(p.x, p.z, d.x, d.z, sign, ch.visY, 0.55, 0.018);
    if (!floor) return null;
    const n = floor.n;
    for (const [x, z] of [[0.036, -0.06], [-0.036, -0.06], [0.04, 0.012], [-0.04, 0.012], [0.045, 0.058], [-0.045, 0.058], [0.05, 0.107], [-0.05, 0.107], [0, 0.15]]) {
      const dx = d.x * z + d.z * x, dz = d.z * z - d.x * x;
      const h = ch.groundAt(p.x + dx, ch.visY, p.z + dz, 0.68);
      const y = floor.point.y - (n.x * dx + n.z * dz) / n.y;
      if (h && h.point.y > y + 0.017) return null;
    }
    return floor;
  }

  // Predict touchdown at the end of this swing. Aim the toes a little
  // further into the turn, so the hip is neutral near mid-stance.
  footprint(side, time) {
    const ch = this.ch, foot = this.feet[side], sign = foot.sign;
    const turn = smooth(0.25, 2.6, Math.abs(ch.yawRate));
    const moving = ch.input.move.lengthSq() > 0.001;
    const launch = this.weight < 1 && moving && Math.abs(ch.turnErr) < 0.35;
    const v = launch ? Math.max(ch.speed, 1.15 * ch.input.move.length()) : clamp(ch.speed + 0.105 * ch.spdA, 0, 1.34);
    const predicted = moving && Math.abs(ch.turnErr) < 1.25 ? lerp(v, Math.max(ch.speed, 1.05), 0.55) : v;
    const reach = moving ? Math.min(1.17, predicted * this.cycle) * (0.238 - 0.024 * turn) - (launch ? 0.034 * (1 - this.weight) : 0) : -0.016;
    const yaw = ch.predictYaw(time);
    const hd = yaw + sign * 0.074 + clamp(angle(ch.predictYaw(time + this.cycle * 0.21) - yaw), -0.39, 0.39);
    const root = ch.predictRoot(moving ? time : Math.min(time, 0.13));
    const extra = (predicted - ch.speed) * Math.max(0, time - (launch ? 0.125 : 0.045));
    root.x += Math.sin(yaw) * extra;
    root.z += Math.cos(yaw) * extra;
    const width = 0.054 + 0.045 * turn + 0.016 * (1 - this.motion) + 0.023 * ch.crouchW;
    const p = offset(root, yaw, sign * width, reach);
    const rawX = p.x, rawZ = p.z;
    const other = this.feet[side === 'left' ? 'right' : 'left'].anchor;
    const floor0 = ch.groundAt(p.x, ch.visY, p.z);
    // One tread per step, including the approach. Looking at the
    // capsule alone would discover the descent one step too late.
    if (moving && floor0 && Math.abs(floor0.point.y - other.y) > 0.27) {
      for (let d = 0.04; d <= 0.44; d += 0.035) {
        const near = offset(p, yaw, 0, -d);
        const floor = ch.groundAt(near.x, ch.visY, near.z);
        if (!floor || Math.abs(floor.point.y - other.y) > 0.255) continue;
        p.copy(offset(near, yaw, 0, -0.11));
        break;
      }
    }
    const dir = direction(hd);
    // Prefer the top of a kerb to a landing immediately behind it.
    // Check across the path of the boot, even if the floor at the two
    // ends of the stride has exactly the same height.
    const to = p.clone().sub(other).dot(dir);
    if (moving && to > 0.24) {
      for (let d = to - 0.16; d > 0; d -= 0.055) {
        const test = offset(p, hd, 0, -d);
        const h = ch.groundAt(test.x, ch.visY, test.z);
        if (!h || h.n.y < 0.97 || h.point.y < other.y + 0.07 || h.point.y > other.y + 0.27) continue;
        if (floor0 && floor0.point.y + 0.06 < h.point.y) p.copy(offset(test, hd, 0, 0.088));
        break;
      }
    }
    const at = pt => {
      const h = this.support(pt, hd, sign);
      return h && Math.abs(h.point.y - other.y) < 0.31 ? h : null;
    };
    let floor = at(p);
    if (!floor) {
      for (const delta of [0.035, -0.035, 0.07, -0.07, 0.11, -0.11, 0.155, -0.155, 0.20, -0.20]) {
        const shifted = offset(p, yaw, 0, delta);
        floor = at(shifted);
        if (floor) { p.copy(shifted); break; }
      }
    }
    if (!floor) {
      for (const d of [0, 0.065, -0.065, 0.12, -0.12]) {
        const shifted = offset(p, yaw, sign * 0.056, d);
        floor = at(shifted);
        if (floor) { p.copy(shifted); break; }
      }
    }
    floor ??= ch.groundAt(p.x, ch.visY, p.z);
    p.y = floor?.point.y ?? ch.visY;
    return { p, normal: new THREE.Vector3().copy(floor?.n ?? up), hd, ax: p.x - rawX, az: p.z - rawZ };
  }

  // The footprint denotes where the ankle would stand with the entire
  // sole flat. During loading rotate about the heel, then about the toe
  // hinge. The toe cap stays on the floor until the foot actually leaves.
  rock(anchor, normal, hd, pitch, bend) {
    const h = this.ch.ankleH;
    const forward = direction(hd).projectOnPlane(normal).normalize();
    const left = new THREE.Vector3().crossVectors(normal, forward);
    const pivot = pitch < 0 ? BALL : HEEL;
    const radius = h - (pitch < 0 ? TOE_H : 0);
    const sin = Math.sin(pitch), cos = Math.cos(pitch);
    // The planner measures x/z at the ankle. Offset vertically from
    // its projection on the plane, even when traversing a steep slope.
    const p = anchor.clone().addScaledVector(up, h / Math.max(0.65, normal.y))
      .addScaledVector(normal, -pivot * sin - radius * (1 - cos))
      .addScaledVector(forward, pivot * (1 - cos) - radius * sin);
    // At the end of push-off the centre of pressure rolls from the
    // metatarsal joint to the toe tip. Pivot about the new contact.
    const tip = Math.max(0, -pitch - bend);
    p.addScaledVector(normal, 0.046 * Math.sin(tip) - TOE_H * (1 - Math.cos(tip)))
      .addScaledVector(forward, 0.046 * (1 - Math.cos(tip)) + TOE_H * Math.sin(tip));
    const q = this.ch.legs.basisQ(left, normal, forward, new THREE.Quaternion());
    q.premultiply(new THREE.Quaternion().setFromAxisAngle(left, -pitch));
    return { p, q, hd, bend, normal, ground: anchor.y };
  }

  contact(foot, phase) {
    const toe = smooth(0.375, OFF + 0.04, phase) ** 2;
    const tilt = foot.strike * (1 - smooth(0, 0.115, phase)) - foot.roll * toe - foot.pivot * (1 - toe);
    return this.rock(foot.anchor, foot.normal, foot.hd, tilt, Math.max(0, -tilt - foot.roll * 0.41 * smooth(0.525, OFF + 0.06, phase)));
  }

  // Maximum terrain height between the two footprints. Sample the
  // width of the boot as well as its centre line. Reuse the profile
  // through the swing unless the destination moves appreciably.
  profile(foot, s) {
    const ch = this.ch, a = foot.anchor, b = s.p;
    const path = b.clone().sub(a).setY(0);
    const distance = path.length();
    const across = path.clone().cross(up).normalize();
    const ray = new THREE.Vector3();
    let peak = Math.max(a.y, b.y);
    let first = 1, last = 0;
    for (let i = 1, n = Math.ceil(distance / 0.045); i < n; i++) {
      const u = i / n;
      for (const side of [-0.04, 0, 0.04]) {
        ray.copy(a).addScaledVector(path, u).addScaledVector(across, side);
        const h = ch.groundAt(ray.x, ch.visY, ray.z, 0.70);
        if (!h || h.point.y > Math.max(a.y, b.y) + 0.36) continue;
        const y = h.point.y;
        peak = Math.max(peak, y);
        if (y > a.y + 0.055) first = Math.min(first, (distance * u - 0.145) / distance);
        if (y > b.y + 0.055) last = Math.max(last, (distance * u + 0.045) / distance);
      }
    }
    return { peak, first, last, destination: b.clone() };
  }

  // Plan while there is time to steer, commit the final few centimetres.
  // Limiting the rate of retargeting keeps a last moment reversal from
  // throwing the boot through the standing leg.
  swing(side, foot, phase, dt) {
    const ch = this.ch;
    const from = foot.swing?.start ?? (foot.initial && this.weight < 0.2 ? phase : OFF);
    const u = (phase - from) / (1 - from);
    const target = this.footprint(side, this.cycle * (1 - phase));
    if (!foot.swing) {
      foot.swing = { ...target, start: from, travel: this.stride };
    }
    const s = foot.swing;
    s.ax = target.ax; s.az = target.az;
    const steer = 1 - smooth(0.52, 0.93, u);
    const delta = target.p.clone().sub(s.p);
    const gain = (1 - Math.exp(-dt * 22)) * steer;
    // On a stepped surface a linear blend of two footholds can be an edge.
    if (Math.abs(delta.y) > 0.06) {
      if (u < 0.16) { s.p.copy(target.p); s.normal.copy(target.normal); }
    } else {
      const maxSteer = ch.input.move.lengthSq() > 0.001 ? 0.08 : 0.14;
      const proposal = s.p.clone().addScaledVector(delta.clampLength(0, maxSteer), gain);
      const floor = this.support(proposal, s.hd, foot.sign);
      if (floor && Math.abs(floor.point.y - s.p.y) < 0.045) {
        s.p.copy(proposal).setY(floor.point.y);
        s.normal.lerp(target.normal, gain).normalize();
      }
    }
    s.hd += clamp(angle(target.hd - s.hd), -0.45, 0.45) * gain;
    s.travel = lerp(s.travel, this.stride, gain);
    const rise = s.p.y - foot.anchor.y;
    if (!s.path || (u < 0.53 && s.p.distanceTo(s.path.destination) > 0.045)) {
      s.path = this.profile(foot, s);
    }
    const size = smooth(0.05, 1.12, s.travel);
    const hill = smooth(0.025, 0.125, Math.abs(rise));
    s.strike = size * lerp(0.22, 0.266, smooth(0.97, 0.999, s.normal.y)) * (1 - hill);
    const lift = foot.roll;
    const toeOff = smooth(0.375, OFF + 0.04, phase) ** 2;
    const level = smooth(0.97, 0.999, Math.min(s.normal.y, foot.normal.y));
    const loose = size * (1 - hill) * level;
    const pitch = -(lift * toeOff + foot.pivot * (1 - toeOff)) * (1 - smooth(0.11 + loose * 0.08, 0.67 + loose * 0.135, u))
      + s.strike * smooth(0.60 + loose * 0.066, 0.992, u);
    const bend = Math.max(0, -pitch - lift * 0.41 * smooth(0.525, OFF + 0.06, phase)) * (1 - smooth(0.06, 0.38, u));
    const turn = foot.hd + angle(s.hd - foot.hd) * smooth(0, 0.985, u);
    const bounded = ch.yaw + foot.sign * clamp(angle(turn - ch.yaw) * foot.sign, -0.21, 0.47);
    const hd = turn + angle(bounded - turn) * smooth(0, 0.44, u);
    const peak = Math.max(s.path.peak, s.p.y, foot.anchor.y);
    const stepUp = peak - foot.anchor.y, stepDown = peak - s.p.y;
    const delay = smooth(0.04, 0.16, stepUp) * (1 - smooth(0, 0.5, s.path.first));
    const early = smooth(0.04, 0.16, stepDown) * smooth(0.5, 1, s.path.last);
    // As the foot leaves a high tread, get the heel past the edge
    // early. Give the knee most of the swing to extend on the way down.
    const descent = smooth(0.06, 0.22, -rise);
    const across = smooth(0.18 * delay + 0.058 * loose, 1 - 0.23 * early - 0.052 * descent, u);
    const riseTime = 0.55 - 0.20 * delay;
    const dropTime = lerp(0.48 + 0.17 * early, 0.26 + 0.04 * early, descent);
    const p = foot.anchor.clone().lerp(s.p, across);
    p.y = foot.anchor.y + stepUp * smooth(0, riseTime, u) - stepDown * smooth(dropTime, 1, u);
    if (descent > 0) {
      const slope = (s.p.x - foot.anchor.x) * foot.normal.x + (s.p.z - foot.anchor.z) * foot.normal.z;
      const samePlane = 1 - smooth(0.01, 0.055, Math.abs(rise + slope / foot.normal.y));
      p.y = lerp(p.y, foot.anchor.y + across * rise, descent * samePlane);
    }
    const n = foot.normal.clone().lerp(s.normal, smooth(0.1, 0.88, u)).normalize();
    const pose = this.rock(p, n, hd, pitch, bend);
    // The chord between two footprints cuts across the inside of a bend.
    // Carry the free knee around the support leg instead.
    const left = new THREE.Vector3(Math.cos(ch.yaw), 0, -Math.sin(ch.yaw)).multiplyScalar(foot.sign);
    const sidePos = pose.p.clone().sub(ch.avatar.root.position).dot(left);
    const room = 0.063 + 0.019 * smooth(0.3, 1.5, Math.abs(ch.yawRate));
    const free = smooth(0, 0.25, u) * (1 - smooth(0.8, 1, u));
    pose.p.addScaledVector(left, Math.max(0, room - sidePos) * free);
    // Early heel rise, then toe clearance while the shin swings through.
    const arc = 16 * u * u * (1 - u) * (1 - u);
    const upstroke = smooth(-0.02, 0.202, u) * (1 - smooth(0.215, 0.74, u));
    pose.p.y += (0.018 + 0.007 * size + 0.023 * hill) * arc + (0.047 - 0.004 * loose) * size * upstroke + 0.006 * size * smooth(0.5, 0.71, u) * (1 - smooth(0.71, 1, u));
    // Near landing the shin swings ahead while the toes lift. The ankle
    // is no longer pivoting on the toe, so let the heel descend on its
    // own curve, with zero vertical speed as it touches down.
    const heel = ch.ankleH * Math.cos(s.strike) - HEEL * Math.sin(s.strike);
    const settle = loose * smooth(0.49, 0.735, u);
    pose.p.y = lerp(pose.p.y, p.y + heel + 0.0215 * (1 - smooth(0.673, 1, u)), settle);
    return pose;
  }

  footPose(side, dt) {
    const ch = this.ch, foot = this.feet[side], f = ch.feet[side];
    const phase = wrap(this.phase + (side === 'right' ? 0.5 : 0));
    f.landed = false;
    if (phase > OFF) {
      const pose = this.swing(side, foot, phase, dt);
      const { p } = foot.swing;
      f.plan = { x: p.x, y: p.y, z: p.z, ax: foot.swing.ax, az: foot.swing.az, u: (phase - OFF) / (1 - OFF) };
      f.planted = false;
      return pose;
    }
    if (foot.swing) {
      const s = foot.swing;
      foot.anchor.copy(s.p); foot.normal.copy(s.normal);
      foot.hd = ch.yaw + foot.sign * clamp(angle(s.hd - ch.yaw) * foot.sign, -0.21, 0.47);
      foot.strike = s.strike; foot.initial = false; foot.pivot = 0;
      foot.swing = null;
      f.landed = true;
      f.since = 0;
      if (ch.speed > 0.14 || Math.abs(ch.yawRate) > 0.25) {
        const { x, y, z } = foot.anchor;
        ch.sfxEvents.push({ type: 'step', side, speed: ch.speed, x, y, z });
      }
    }
    f.plan = null;
    if (phase < 0.35 && !this.resting) {
      foot.roll = 0.95 * smooth(0.08, 1.12, this.stride);
    }
    const rearward = ch.avatar.root.position.clone().sub(foot.anchor).dot(direction(ch.yaw));
    if (this.resting) {
      // Finish double support with both soles down. Freezing the gait
      // clock alone would leave the rear foot balanced on its toe.
      const decay = Math.exp(-24 * dt);
      foot.strike *= decay;
      foot.roll *= decay;
    } else {
      if (ch.input.move.lengthSq() < 0.001) foot.roll *= Math.exp(-9 * dt);
      foot.roll = Math.max(foot.roll, 0.92 * smooth(0.10, 0.31, rearward));
    }
    const rel = angle(foot.hd - ch.yaw) * foot.sign;
    const limit = ch.legs.comfort();
    const pivot = 0.24 * smooth(0.6, 2.25, Math.max(Math.abs(ch.yawRate), ch.turnWant)) * smooth(0.06, 0.31, phase);
    foot.pivot += (pivot - foot.pivot) * (1 - Math.exp(-dt * 25));
    const canTurn = foot.pivot > 0.04 || phase > 0.425;
    const hd = canTurn ? ch.yaw + foot.sign * clamp(rel, -limit.in, limit.out) : foot.hd;
    if (Math.abs(angle(hd - foot.hd)) > 1e-6) {
      const r = BALL;
      foot.anchor.x += r * (Math.sin(foot.hd) - Math.sin(hd));
      foot.anchor.z += r * (Math.cos(foot.hd) - Math.cos(hd));
      foot.hd = hd;
    }
    const pose = this.contact(foot, phase);
    f.planted = Math.abs(pose.bend) < 0.001 && (phase >= 0.115 || foot.strike < 0.001);
    f.since += dt;
    f.lock.copy(foot.anchor);
    return pose;
  }

  // Transfer the load from the old support to the new one. Keep a little
  // flex in the supporting knee, without the squat from the source rig.
  solve(dt) {
    const ch = this.ch, a = ch.avatar, hips = a.bone('hips');
    const targets = {};
    ch.debug.feet.length = 0;
    for (const s of sides) {
      const foot = this.feet[s], f = ch.feet[s];
      const target = targets[s] = this.footPose(s, dt);
      // Brake the last centimetres using the *solved* ankle. Near full
      // extension a leg can be a little behind the commanded trajectory.
      const landing = foot.swing?.p ?? foot.anchor;
      const phase = wrap(this.phase + (s === 'left' ? 0 : 0.5));
      if (f.previous && (foot.swing?.strike ?? foot.strike) > 0.05 && (phase > 0.82 || phase < 0.16)) {
        const h = f.previous.y - landing.y - ch.ankleH;
        const v = 0.26 + 5 * Math.max(0, h - 0.025) + 4 * smooth(0.033, 0.115, h);
        target.p.y = Math.max(target.p.y, f.previous.y - v * dt);
      }
    }
    const lead = this.phase < 0.5 ? 'left' : 'right';
    const rear = lead === 'left' ? 'right' : 'left';
    const p = this.phase % 0.5;
    // Up: plant the high foot, then straighten it. Down: lower the
    // centre of mass over the *old* support before the new heel touches.
    const support = this.feet[lead].anchor.y;
    const last = Math.min(support, this.feet[rear].anchor.y);
    const next = Math.min(support, this.feet[rear].swing?.p.y ?? support);
    const base = lerp(last, support, smooth(0, 0.42, p)) + (next - support) * smooth(0.087, 0.405, p);
    const stride = smooth(0.2, 1.14, this.stride);
    const bob = 0.5 + 0.5 * Math.cos(2 * TAU * (p + 0.05));
    const rest = a.vrm.humanoid.normalizedRestPose.hips.position[1];
    const hipPos = hips.getWorldPosition(new THREE.Vector3());
    const high = Math.sin(TAU * (p - 0.057));
    let y = base + rest - 0.005 - bob * (0.008 * this.motion + 0.029 * stride)
      + 0.0060 * stride * high * high;
    const crouch = ch.weights.crouch_idle + ch.weights.crouch_walk;
    y -= (rest - 0.541) * crouch;
    for (const s of sides) {
      const hip = a.bone(s + 'UpperLeg').getWorldPosition(new THREE.Vector3());
      const goal = targets[s].p;
      const r2 = (hip.x - goal.x) ** 2 + (hip.z - goal.z) ** 2;
      const reach = goal.y + Math.sqrt(Math.max(0, (ch.legLen * 0.995) ** 2 - r2)) - (hip.y - hipPos.y);
      const allowance = this.feet[s].swing ? 0.024 : 0.001;
      y = Math.min(y, Math.max(base + rest - 0.068, reach + allowance));
    }
    const y0 = this.height ?? hipPos.y;
    const omega = 39, k = 1 + omega * dt;
    this.velocityY = (this.velocityY + (y - y0) * omega * omega * dt) / (k * k);
    this.velocityY = clamp(this.velocityY, -0.97 - crouch, 1.05 + crouch);
    this.height = y0 + this.velocityY * dt;
    hips.position.y += (this.height - hipPos.y) / Math.cos(ch.lean.roll * 0.65);
    hips.updateWorldMatrix(false, true);
    ch.legs.supY = ch.legs.bodyY = base;
    ch.legs.supV = ch.legs.fallV = ch.reach = 0;
    ch.legs.supInit = true;
    ch.pelvis = base - a.root.position.y;
    this.place(targets, dt);
  }

  place(targets, dt) {
    const ch = this.ch;
    const facing = direction(ch.yaw);
    for (const s of sides) {
      const pose = targets[s], f = ch.feet[s];
      f.hd = pose.hd;
      f.tx = pose.p.x; f.tz = pose.p.z; f.ground = f.gy = f.gc = pose.ground;
      f.lift = f.air = Math.max(0, pose.p.y - pose.ground - ch.ankleH);
      f.seen = f.init = true;
      f.anim.copy(pose.p); f.animQ.copy(pose.q);
      f.stance = f.planted ? 1 : 0;
      f.n.copy(pose.normal); f.hitN = f.n;
      f.fwd = direction(pose.hd);
      f.hang = f.heel = f.lowS = 0;
      f.toe = pose.bend;
      ch.legs.solve(s, pose.p, facing, 1, dt, pose);
    }
  }

  // A high step needs two separate swings. Start from the posed feet
  // (including an interrupted swing) and keep the supporting foot below
  // until the leading sole has taken the weight on top.
  beginStep(step) {
    const ch = this.ch, a = ch.avatar;
    const bone = name => a.bone(name).getWorldPosition(new THREE.Vector3());
    this.active = true;
    this.height = bone('hips').y;
    step.y0 = this.height;
    step.hips = a.bone('hips').position.clone();
    step.hipsQ = a.bone('hips').quaternion.clone();
    step.drive = this.drive ?? 0;
    step.feet = {};
    for (const side of sides) {
      const sign = side === 'left' ? 1 : -1;
      const p = bone(side + 'Foot');
      const q = a.bone(side + 'Foot').getWorldQuaternion(new THREE.Quaternion());
      const dist = p.clone().sub(step.start).dot(step.dir);
      const h = ch.groundAt(p.x, step.start.y, p.z, 0.29);
      const y = h?.point.y ?? step.start.y;
      step.feet[side] = { p, q, sign, y, dist, clear: p.y - ch.ankleH - y, toe: ch.feet[side].toe };
    }
    const { left, right } = step.feet;
    // Keep the foot closest to the floor. In double support the one
    // behind has room for a full swing, the front one carries her.
    const score = f => f.clear - f.dist * 0.11;
    step.lead = score(left) > score(right) ? 'left' : 'right';
    const support = step.feet[step.lead === 'left' ? 'right' : 'left'];
    step.a1 = Math.max(0.02, Math.min(step.a1, support.dist + 0.27));
    for (const side of sides) {
      const foot = step.feet[side];
      const along = step.edgeDist + (side === step.lead ? 0.132 : 0.475);
      const anchor = offset(step.start, step.yaw, foot.sign * 0.064, along);
      const floor = ch.groundAt(anchor.x, step.ledge.top, anchor.z, 0.19, 0.23);
      anchor.y = floor?.point.y ?? step.ledge.top;
      const normal = new THREE.Vector3().copy(floor?.n ?? up);
      this.feet[side] = { anchor, normal, hd: step.yaw + foot.sign * 0.066, sign: foot.sign,
        strike: 0, roll: 0, pivot: 0, swing: null, initial: false };
    }
  }

  stepPosture(step) {
    const a = this.ch.avatar, { t, t1, dur } = step;
    const load = smooth(0, t1, t) * (1 - smooth(t1, dur, t));
    const sign = step.lead === 'left' ? 1 : -1;
    const sway = smooth(0, t1 * 0.65, t) - 2 * smooth(t1 * 0.65, t1 + 0.3, t) + smooth(t1 + 0.3, dur, t);
    const blend = smooth(0, 0.20, t);
    if (step.drive > 0 && blend < 1) {
      this.drive = step.drive * (1 - blend);
      this.pose();
    }
    const hips = a.bone('hips');
    hips.position.x = lerp(step.hips.x, hips.position.x, blend) - this.ch.v0sign * sign * 0.026 * sway;
    hips.position.z = lerp(step.hips.z, hips.position.z, blend);
    a.blendBone('hips', torso(-0.108, -sign * 0.08, 0), load);
    hips.quaternion.slerp(step.hipsQ, 1 - blend);
    a.addBone('spine', torso(0.20 * load));
    a.addBone('chest', torso(0.11 * load));
    a.addBone('head', torso(-0.12 * load));
  }

  solveStep(step, dt) {
    const ch = this.ch, a = ch.avatar, { t, t1, dur, lead } = step;
    const targets = {};
    ch.debug.feet.length = 0;
    for (const side of sides) {
      const f = ch.feet[side], start = step.feet[side], end = this.feet[side];
      const first = side === lead;
      const u = first ? Math.min(1, t / t1) : Math.max(0, (t - t1 - 0.045) / (dur - t1 - 0.045));
      const pose = this.rock(end.anchor, end.normal, end.hd, 0, 0);
      const pause = Math.max(0, step.edgeDist - start.dist - 0.185);
      const high = smooth(0, 0.78, u);
      const forward = smooth(0.60, 1, u);
      const over = smooth(0, 0.73, u);
      const mid = start.p.clone().addScaledVector(step.dir, pause * over);
      const down = first ? 0 : smooth(0, 0.135, t);
      const floor = lerp(start.p.y, start.y + ch.ankleH, down);
      const crest = Math.max(0, step.ledge.top - end.anchor.y);
      const height = lerp(floor, pose.p.y, high) + 0.050 * 16 * u * u * (1 - u) * (1 - u)
        + (crest + 0.018) * smooth(0.3, 0.64, u) * (1 - smooth(0.81, 1, u));
      pose.p.lerpVectors(mid, pose.p, forward).setY(height);
      pose.q.slerp(start.q, 1 - smooth(0, first ? 0.70 : 0.18, first ? u : t));
      pose.bend = start.toe * (1 - smooth(0, 0.34, u));
      pose.ground = lerp(start.y, end.anchor.y, high);
      if (!first) {
        const behind = step.a1 - start.dist;
        const push = 0.39 * smooth(0.12, 0.27, behind) * smooth(0, t1 * 0.58, t);
        const pushOff = this.rock(start.p.clone().setY(start.y), up, step.yaw + start.sign * 0.066, -push, push);
        const fade = 1 - smooth(0, 0.54, u);
        pose.p.x += (pushOff.p.x - start.p.x) * fade;
        pose.p.z += (pushOff.p.z - start.p.z) * fade;
        pose.p.y += (pushOff.p.y - start.y - ch.ankleH) * fade;
        pose.q.slerp(pushOff.q, fade * smooth(0, 0.13, t));
        pose.bend += push * fade;
      }
      f.plan = null;
      f.landed = u >= 1 && !start.landed;
      if (f.landed) {
        start.landed = true;
        const { x, y, z } = end.anchor;
        ch.sfxEvents.push({ type: 'step', side, x, y, z, speed: 0.85 });
      }
      f.planted = (u === 0 && pose.bend < 0.002) || u >= 1;
      f.lock.copy(pose.p);
      targets[side] = pose;
    }
    const hips = a.bone('hips');
    const rest = a.vrm.humanoid.normalizedRestPose.hips.position[1];
    const load = smooth(0, t1, t);
    const climb = smooth(t1, dur - 0.08, t);
    const low = step.start.y + rest - 0.031;
    const level = (this.feet.left.anchor.y + this.feet.right.anchor.y) * 0.5;
    const y = lerp(step.y0, low, load) + (level + rest - 0.037 - low) * climb;
    hips.position.y += y - hips.getWorldPosition(new THREE.Vector3()).y;
    hips.updateWorldMatrix(false, true);
    this.place(targets, dt);
    if (step.finish) {
      this.phase = lead === 'left' ? 0.5 : 0;
      this.speed = ch.spd;
      this.drive = 0;
      this.height = y;
      this.velocityY = 0;
      this.resting = false;
      this.weight = 0;
    }
  }
}

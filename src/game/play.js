// Playground: third-person Rizzi on a physical test course.
import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { Avatar } from '../avatar.js';
import { createSky } from './sky.js';
import { Character, TUNING } from './character.js';
import { buildWorld } from './world.js';
import { SoundEngine } from './sound.js';
import { PlaygroundFX } from './fx.js';

const $ = (s) => document.querySelector(s);
const base = import.meta.env.BASE_URL;
const touchScreen = matchMedia('(pointer: coarse)').matches;
document.body.classList.toggle('touch', touchScreen);
document.body.classList.toggle('collapsed', touchScreen || innerWidth <= 720);

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
$('#app').appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.fog = new THREE.Fog('#eef2f1', 28, 85);
scene.add(createSky(120));
const camera = new THREE.PerspectiveCamera(42, innerWidth / innerHeight, 0.08, 300);
const SUN_OFF = new THREE.Vector3(6, 14, 5);
const SUN_DIR = SUN_OFF.clone().normalize();
const SUN_RIGHT = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), SUN_DIR).normalize();
const SUN_UP = new THREE.Vector3().crossVectors(SUN_DIR, SUN_RIGHT).normalize();
const SHADOW_SPAN = 18;
const SHADOW_MAP = 2048;
const SHADOW_TEXEL = SHADOW_SPAN / SHADOW_MAP;

const sun = new THREE.DirectionalLight(0xffffff, 2.5);
sun.castShadow = true;
sun.shadow.mapSize.set(SHADOW_MAP, SHADOW_MAP);
Object.assign(sun.shadow.camera, { left: -SHADOW_SPAN / 2, right: SHADOW_SPAN / 2, top: SHADOW_SPAN / 2, bottom: -SHADOW_SPAN / 2, near: 1, far: 50 });
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.03;
scene.add(sun, sun.target, new THREE.AmbientLight(0xffffff, 1.1));

await RAPIER.init();
const world = buildWorld(RAPIER, true);
scene.add(world.group);
const sound = new SoundEngine();
const fx = new PlaygroundFX();
scene.add(fx.group);

const avatar = new Avatar();
scene.add(avatar.root);
await avatar.load(`${base}models/rizzi.vrm`, (p) => { $('#bar').style.width = `${Math.round(p * 80)}%`; });
avatar.vrm.scene.traverse((o) => { if (o.isMesh) o.castShadow = true; });
const hero = new Character(avatar, world, RAPIER);
await hero.load(`${base}animations/`);
$('#bar').style.width = '100%';
$('#loading').classList.add('done');

// ------------------------------------------------------------------ input
const keys = new Set();
const cam = { yaw: Math.PI, pitch: 0.22, dist: 4.2, target: new THREE.Vector3(0, 1.1, 0) };
const el = renderer.domElement;
let walkMode = false;
let crouchMode = false;
let slow = false;
const syncCrouchUI = () => {
  $('#t-crouch').checked = crouchMode;
  $('#b-crouch').classList.toggle('on', crouchMode);
};
const setCrouch = (v) => {
  crouchMode = v;
  syncCrouchUI();
};
const triggerCrouchOrSlide = () => {
  if (!crouchMode && hero.state === 'ground' && hero.speed > 2.2) hero.input.slide = true;
  else setCrouch(!crouchMode);
};
const togglePointerLock = () => {
  if (document.pointerLockElement === el) document.exitPointerLock?.();
  else el.requestPointerLock?.();
};
const PREVENT = new Set(['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') {
    // Preserve keyboard activation of checkboxes. Movement keys return
    // control to the game after a click on a setting.
    if (e.target.type !== 'checkbox' || e.code === 'Space' || e.code === 'Tab') return;
    if (e.code.startsWith('Key') || e.code.startsWith('Arrow')) e.target.blur();
  }
  if (PREVENT.has(e.code)) e.preventDefault();
  if (e.repeat) return;
  keys.add(e.code);
  if (e.code === 'Space') { if (crouchMode) setCrouch(false); else hero.input.jump = true; }
  if (e.code === 'KeyE') { setCrouch(false); hero.input.roll = true; }
  if (e.code === 'KeyF') { setCrouch(false); hero.input.interact = true; }
  if (e.code === 'KeyQ' || e.code === 'KeyX') triggerCrouchOrSlide();
  if (e.code === 'KeyG') hero.input.dance = true;
  if (e.code === 'KeyM') togglePointerLock();
  if (e.code === 'KeyC') { walkMode = !walkMode; $('#t-walk').checked = walkMode; }
  if (e.code === 'KeyR') { setCrouch(false); hero.teleport(...world.spawn); }
});
addEventListener('keyup', (e) => keys.delete(e.code));
addEventListener('blur', () => { keys.clear(); drag = null; });

// camera: drag to orbit (or optional pointer-lock mouse-look), wheel to zoom
let drag = null;
el.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'touch' || document.pointerLockElement === el) return;
  drag = { x: e.clientX, y: e.clientY, id: e.pointerId };
  el.setPointerCapture(e.pointerId);
});
el.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'touch') return;
  if (document.pointerLockElement === el) {
    cam.yaw -= e.movementX * 0.0042;
    cam.pitch = THREE.MathUtils.clamp(cam.pitch + e.movementY * 0.0036, -0.5, 1.25);
    return;
  }
  if (!drag) return;
  cam.yaw -= (e.clientX - drag.x) * 0.006;
  cam.pitch = THREE.MathUtils.clamp(cam.pitch + (e.clientY - drag.y) * 0.005, -0.5, 1.25);
  drag.x = e.clientX; drag.y = e.clientY;
});
const clearDrag = () => { drag = null; };
el.addEventListener('pointerup', clearDrag);
el.addEventListener('pointercancel', clearDrag);
el.addEventListener('lostpointercapture', clearDrag);
el.addEventListener('dblclick', (e) => { if (e.pointerType !== 'touch') togglePointerLock(); });
document.addEventListener('pointerlockchange', () => { $('#t-freelook').checked = document.pointerLockElement === el; });
el.addEventListener('wheel', (e) => { e.preventDefault(); cam.dist = THREE.MathUtils.clamp(cam.dist * Math.exp(e.deltaY * 0.001), 1.6, 12); }, { passive: false });
el.addEventListener('contextmenu', (e) => e.preventDefault());

// touch: left half = stick (with visual indicator), right half = camera, buttons for actions
const stick = { id: null, x0: 0, y0: 0, x: 0, y: 0 };
const look = { id: null, x: 0, y: 0 };
const stickUI = $('#stick-ui'), stickThumb = $('#stick-thumb');
const updateStickUI = () => {
  const on = stick.id !== null;
  stickUI.classList.toggle('on', on);
  if (on) {
    stickUI.style.transform = `translate(${stick.x0}px, ${stick.y0}px)`;
    stickThumb.style.transform = `translate(${stick.x * 40}px, ${stick.y * 40}px)`;
  }
};
el.addEventListener('touchstart', (e) => {
  e.preventDefault();
  document.body.classList.add('touch');
  for (const t of e.changedTouches) {
    if (t.clientX < innerWidth * 0.45 && stick.id === null) {
      Object.assign(stick, { id: t.identifier, x0: t.clientX, y0: t.clientY, x: 0, y: 0 });
      updateStickUI();
    } else if (look.id === null) Object.assign(look, { id: t.identifier, x: t.clientX, y: t.clientY });
  }
}, { passive: false });
el.addEventListener('touchmove', (e) => {
  e.preventDefault();
  for (const t of e.changedTouches) {
    if (t.identifier === stick.id) {
      stick.x = THREE.MathUtils.clamp((t.clientX - stick.x0) / 60, -1, 1);
      stick.y = THREE.MathUtils.clamp((t.clientY - stick.y0) / 60, -1, 1);
      updateStickUI();
    }
    if (t.identifier === look.id) {
      cam.yaw -= (t.clientX - look.x) * 0.007;
      cam.pitch = THREE.MathUtils.clamp(cam.pitch + (t.clientY - look.y) * 0.006, -0.5, 1.25);
      look.x = t.clientX; look.y = t.clientY;
    }
  }
}, { passive: false });
const endTouch = (e) => {
  for (const t of e.changedTouches) {
    if (t.identifier === stick.id) { Object.assign(stick, { id: null, x: 0, y: 0 }); updateStickUI(); }
    if (t.identifier === look.id) look.id = null;
  }
};
el.addEventListener('touchend', endTouch);
el.addEventListener('touchcancel', endTouch);
let touchSprint = false;
for (const [sel, fn] of [
  ['#b-jump', () => { if (crouchMode) setCrouch(false); else hero.input.jump = true; }],
  ['#b-roll', () => { setCrouch(false); hero.input.roll = true; }],
  ['#b-crouch', () => triggerCrouchOrSlide()],
  ['#b-act', () => { setCrouch(false); hero.input.interact = true; }],
  ['#act-hint', () => { setCrouch(false); hero.input.interact = true; }],
]) {
  $(sel).addEventListener('pointerdown', (e) => { e.preventDefault(); fn(); });
}
$('#b-run').addEventListener('pointerdown', (e) => { e.preventDefault(); touchSprint = !touchSprint; $('#b-run').classList.toggle('on', touchSprint); });

$('#t-walk').addEventListener('change', (e) => { walkMode = e.target.checked; });
$('#t-crouch').addEventListener('change', (e) => setCrouch(e.target.checked));
$('#t-sound').addEventListener('change', (e) => sound.setMuted(!e.target.checked));
$('#t-freelook').addEventListener('change', (e) => {
  if (e.target.checked && document.pointerLockElement !== el) el.requestPointerLock?.();
  else if (!e.target.checked && document.pointerLockElement === el) document.exitPointerLock?.();
});
$('#t-slow').addEventListener('change', (e) => { slow = e.target.checked; });
$('#t-ik').addEventListener('change', (e) => { debug.visible = e.target.checked; });
$('#panel-close').addEventListener('click', () => document.body.classList.add('collapsed'));
$('#panel-toggle').addEventListener('click', () => document.body.classList.remove('collapsed'));
const places = {
  start: [0, 0, 0, 0],
  stairs: [0, 0, 2.6, 0],
  ledges: [-3.6, 0, 2.6, -Math.PI / 2],
  parkour: [-6.5, 0, 8.2, 0],
  ferry: [-10.5, 0, 8.2, 0],
  pool: [-15.0, 0, -7.8, Math.PI],
  rubble: [0, 0, -2.6, Math.PI],
  hills: [4.6, 0, 0, Math.PI / 2],
  slopes: [-0.8, 0, -11, Math.PI],
};
for (const b of document.querySelectorAll('#places button')) {
  b.addEventListener('click', () => { setCrouch(false); const p = places[b.dataset.place]; hero.teleport(p[0], p[1], p[2], p[3]); cam.yaw = p[3] + Math.PI; b.blur(); });
}

const _inFwd = new THREE.Vector3(), _inRight = new THREE.Vector3();
function readInput() {
  let x = 0, y = 0;
  if (keys.has('KeyW') || keys.has('ArrowUp')) y += 1;
  if (keys.has('KeyS') || keys.has('ArrowDown')) y -= 1;
  if (keys.has('KeyD') || keys.has('ArrowRight')) x += 1;
  if (keys.has('KeyA') || keys.has('ArrowLeft')) x -= 1;
  let sprint = keys.has('ShiftLeft') || keys.has('ShiftRight') || touchSprint;
  if (stick.id !== null) { x += stick.x; y -= stick.y; }
  const pad = navigator.getGamepads?.()[0];
  if (pad) {
    const dz = (v) => (Math.abs(v) > 0.15 ? v : 0);
    x += dz(pad.axes[0]); y -= dz(pad.axes[1]);
    cam.yaw -= dz(pad.axes[2] ?? 0) * 0.05;
    cam.pitch = THREE.MathUtils.clamp(cam.pitch + dz(pad.axes[3] ?? 0) * 0.03, -0.5, 1.25);
    sprint ||= pad.buttons[7]?.pressed || pad.buttons[10]?.pressed;
    if (pad.buttons[0]?.pressed && !readInput.a) { if (crouchMode) setCrouch(false); else hero.input.jump = true; }
    if (pad.buttons[1]?.pressed && !readInput.b) { setCrouch(false); hero.input.roll = true; }
    if (pad.buttons[2]?.pressed && !readInput.x) triggerCrouchOrSlide();
    if (pad.buttons[3]?.pressed && !readInput.y) { setCrouch(false); hero.input.interact = true; }
    readInput.a = pad.buttons[0]?.pressed; readInput.b = pad.buttons[1]?.pressed; readInput.x = pad.buttons[2]?.pressed; readInput.y = pad.buttons[3]?.pressed;
  }
  if (sprint && crouchMode && Math.hypot(x, y) > 0.2) setCrouch(false);
  const len = Math.hypot(x, y);
  if (len > 1) { x /= len; y /= len; }
  // camera-relative: forward is away from the camera
  _inFwd.set(-Math.sin(cam.yaw), 0, -Math.cos(cam.yaw));
  _inRight.set(-_inFwd.z, 0, _inFwd.x);
  hero.input.move.copy(_inFwd.multiplyScalar(y)).addScaledVector(_inRight, x);
  hero.input.sprint = sprint && !crouchMode;
  hero.input.walk = walkMode && !sprint && !crouchMode;
  hero.input.crouch = crouchMode;
}

// ------------------------------------------------------------------ debug overlay (IK targets, capsule)
const debug = new THREE.Group();
debug.visible = false;
scene.add(debug);
const mk = (color) => new THREE.Mesh(new THREE.SphereGeometry(0.035, 12, 8), new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.9 }));
const footMarks = [mk(0xe2472f), mk(0xe2472f)];
const groundMarks = [0, 1].map(() => new THREE.Mesh(new THREE.RingGeometry(0.07, 0.1, 24), new THREE.MeshBasicMaterial({ color: 0x1f8ea0, depthTest: false, transparent: true, side: THREE.DoubleSide })));
const normals = [0, 1].map(() => new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), 0.3, 0x1f8ea0, 0.08, 0.05));
const capsule = new THREE.Mesh(new THREE.CapsuleGeometry(TUNING.radius, hero.halfHeight * 2, 6, 16), new THREE.MeshBasicMaterial({ color: 0x4bb6c6, wireframe: true, transparent: true, opacity: 0.35 }));
// where a swinging foot is going to land (yellow: the spot had to be moved off an edge)
const planMarks = [0, 1].map(() => new THREE.Mesh(new THREE.RingGeometry(0.03, 0.05, 20), new THREE.MeshBasicMaterial({ color: 0x2faa5a, depthTest: false, transparent: true, side: THREE.DoubleSide })));
for (const m of planMarks) m.rotation.x = -Math.PI / 2;
debug.add(...footMarks, ...groundMarks, ...normals, ...planMarks, capsule);
for (const o of [...footMarks, ...groundMarks, ...planMarks]) o.renderOrder = 10;
const UPV = new THREE.Vector3(0, 1, 0);

// ------------------------------------------------------------------ loop
const timer = new THREE.Timer();
timer.connect(document);
const STATE = { ground: 'на земле', air: 'в воздухе', roll: 'перекат', slide: 'подкат', climb: 'подъём', step: 'зашагивает', vault: 'паркур', sit: 'сидит', swim: 'плывёт' };
const actHint = $('#act-hint'), actLabel = $('#act-label'), bAct = $('#b-act');
const head = new THREE.Vector3(), _pos = new THREE.Vector3(), _facing = new THREE.Vector3(), _toCam = new THREE.Vector3(), _want = new THREE.Vector3(), _camDir = new THREE.Vector3(), _zAxis = new THREE.Vector3(0, 0, 1);
let hudT = 0;
renderer.setAnimationLoop(() => {
  timer.update();
  let dt = Math.min(timer.getDelta(), 1 / 20);
  if (slow) dt *= 0.2;
  readInput();
  // Keep capsule, gait, IK and VRM springs on the same clock even at 20–30 fps.
  // Split long frames instead of silently losing everything beyond 1/30 s.
  const steps = Math.max(1, Math.ceil(dt * 50));
  const subDt = dt / steps;
  for (let i = 1; i < steps; i++) {
    hero.step(subDt);
    avatar.update(subDt);
  }
  hero.step(subDt);
  if (hero.sfxEvents.length) {
    for (const ev of hero.sfxEvents) {
      sound.play(ev, hero);
      fx.emit(ev, hero);
    }
    hero.sfxEvents.length = 0;
  }
  fx.update(dt, hero);

  // attention: where she is going; when standing she glances at the camera if it is in front of her
  _pos.copy(hero.position);
  _facing.set(Math.sin(hero.yaw), 0, Math.cos(hero.yaw));
  _toCam.copy(camera.position).sub(_pos).setY(0).normalize();
  if (hero.speed < 0.4 && _toCam.dot(_facing) > 0.15) avatar.focus.copy(camera.position);
  else {
    // she looks where she is about to go: into the turn before the body has finished turning
    if (hero.input.move.lengthSq() > 0.01) _want.copy(hero.input.move).setY(0).normalize();
    else _want.copy(_facing);
    avatar.focus.copy(_pos).addScaledVector(_facing, 2.5).addScaledVector(_want, 4);
    avatar.focus.y += 1.35 - (hero.crouchW ?? 0) * 0.35;
  }
  avatar.expression = hero.dancing || hero.state === 'air' || hero.state === 'vault' || hero.state === 'slide' || hero.speed > TUNING.jog + 0.8
    ? 'Grin'
    : hero.state === 'sit'
      ? 'Warm'
      : (hero.beamW ?? 0) > 0.5
        ? 'Focus'
        : 'Smile';
  avatar.update(subDt);

  // camera follows with a little lag and never goes through the world
  head.copy(_pos);
  head.y += 1.18 - (hero.crouchW ?? 0) * 0.32 - (hero.state === 'slide' ? 0.45 : hero.state === 'sit' ? 0.28 : 0);
  cam.target.lerp(head, 1 - Math.exp(-dt * (slow ? 60 : 12)));
  _camDir.set(Math.sin(cam.yaw) * Math.cos(cam.pitch), Math.sin(cam.pitch), Math.cos(cam.yaw) * Math.cos(cam.pitch));
  let dist = cam.dist;
  const hit = hero.ray({ x: cam.target.x, y: cam.target.y, z: cam.target.z }, { x: _camDir.x, y: _camDir.y, z: _camDir.z }, cam.dist + 0.3);
  if (hit) dist = Math.max(0.5, hit.t - 0.3);
  camera.position.copy(cam.target).addScaledVector(_camDir, dist);
  camera.lookAt(cam.target);
  // snap directional light target to shadow-map texel grid in light space to eliminate shadow swimming
  const su = Math.round(_pos.dot(SUN_RIGHT) / SHADOW_TEXEL) * SHADOW_TEXEL;
  const sv = Math.round(_pos.dot(SUN_UP) / SHADOW_TEXEL) * SHADOW_TEXEL;
  const sw = Math.round(_pos.dot(SUN_DIR) / 0.25) * 0.25;
  sun.target.position.set(0, 0, 0).addScaledVector(SUN_RIGHT, su).addScaledVector(SUN_UP, sv).addScaledVector(SUN_DIR, sw);
  sun.position.copy(sun.target.position).add(SUN_OFF);

  if (debug.visible) {
    hero.debug.feet.forEach((f, i) => {
      footMarks[i].position.copy(f.target);
      groundMarks[i].position.set(f.target.x, f.ground + 0.01, f.target.z);
      groundMarks[i].quaternion.setFromUnitVectors(_zAxis, f.normal);
      normals[i].position.set(f.target.x, f.ground, f.target.z);
      normals[i].setDirection(f.normal);
      footMarks[i].material.opacity = f.lift < 0.04 ? 0.95 : 0.35;
      planMarks[i].visible = !!f.plan && f.plan.y !== null;
      if (planMarks[i].visible) {
        planMarks[i].position.set(f.plan.x, f.plan.y + 0.012, f.plan.z);
        planMarks[i].material.color.set(Math.hypot(f.plan.ax, f.plan.az) > 0.01 ? 0xe0a61e : 0x2faa5a);
      }
    });
    const t = hero.body.translation();
    capsule.position.set(t.x, t.y, t.z);
  }
  renderer.render(scene, camera);

  hudT += dt;
  if (hudT > 0.1) {
    hudT = 0;
    const gait = hero.dancing ? 'танец'
      : hero.carried ? (hero.speed < 0.15 ? 'держит' : 'несёт')
      : (hero.beamW ?? 0) > 0.5 ? 'баланс'
      : (hero.waterDepth ?? 0) > 0.12 ? 'в воде'
      : (hero.pushW2 ?? 0) > 0.35 ? 'толкает'
      : (hero.crouchW ?? 0) > 0.5 ? (hero.speed < 0.15 ? 'присед' : 'крадётся')
      : hero.speed < 0.15 ? 'стоит'
      : hero.speed < TUNING.walk + 0.4 ? 'шаг'
      : hero.speed < TUNING.jog + 0.6 ? 'бег'
      : 'спринт';
    $('#hud-state').textContent = hero.state === 'ground' ? gait : STATE[hero.state];
    $('#hud-speed').textContent = `${hero.speed.toFixed(1)} м/с`;
    $('#hud-height').textContent = `${hero.feetY.toFixed(2)} м`;
    const act = hero.contextAction();
    actHint.classList.toggle('on', !!act);
    if (act) {
      actLabel.textContent = act;
      bAct.textContent = act.toUpperCase();
    }
    bAct.style.display = act ? '' : 'none';
  }
});

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});
window.rizzi = { avatar, hero, world, sound, fx, cam, THREE, TUNING, camera, renderer, scene };

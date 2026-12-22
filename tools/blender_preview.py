"""Headless preview renderer (Cycles CPU, unlit) for VRM/GLB files.

Usage: Blender -b --factory-startup -P tools/blender_preview.py -- model.vrm out_prefix [view,view,...] [WxH] [pose]
Only a build-time sanity check: the real look (MToon) comes from three-vrm in the browser.
"""
import bpy, sys, os, shutil, tempfile, math
from mathutils import Vector, Euler

argv = sys.argv[sys.argv.index('--') + 1:]
model, out = argv[0], argv[1]
views = (argv[2] if len(argv) > 2 else 'front,q3,back,face').split(',')
W, H = [int(x) for x in (argv[3] if len(argv) > 3 else '500x750').split('x')]
pose = argv[4] if len(argv) > 4 else 't'

bpy.ops.wm.read_factory_settings(use_empty=True)
tmp = os.path.join(tempfile.mkdtemp(), 'm.glb')
shutil.copy(model, tmp)
bpy.ops.import_scene.gltf(filepath=tmp)

sc = bpy.context.scene
sc.render.engine = 'CYCLES'
sc.cycles.device = 'CPU'
sc.cycles.samples = 12
sc.cycles.use_denoising = False
sc.cycles.max_bounces = 2
sc.cycles.transparent_max_bounces = 24
sc.render.resolution_x, sc.render.resolution_y = W, H
sc.render.film_transparent = False
sc.view_settings.view_transform = 'Standard'
world = bpy.data.worlds.new('w'); sc.world = world
world.use_nodes = True
world.node_tree.nodes['Background'].inputs[0].default_value = (0.9, 0.86, 0.84, 1)
world.node_tree.nodes['Background'].inputs[1].default_value = 1.0

# Make every material unlit-ish with simple half-lambert so that form is readable.
for mat in bpy.data.materials:
    if not mat.use_nodes: continue
    nt = mat.node_tree
    tex = next((n for n in nt.nodes if n.type == 'TEX_IMAGE' and n.image), None)
    outn = next((n for n in nt.nodes if n.type == 'OUTPUT_MATERIAL'), None)
    if not outn: continue
    for n in list(nt.nodes):
        if n not in (tex, outn): nt.nodes.remove(n)
    diff = nt.nodes.new('ShaderNodeBsdfDiffuse')
    emis = nt.nodes.new('ShaderNodeEmission')
    mix = nt.nodes.new('ShaderNodeMixShader'); mix.inputs[0].default_value = 0.25
    transp = nt.nodes.new('ShaderNodeBsdfTransparent')
    mixa = nt.nodes.new('ShaderNodeMixShader')
    if tex:
        nt.links.new(tex.outputs['Color'], diff.inputs['Color'])
        nt.links.new(tex.outputs['Color'], emis.inputs['Color'])
        nt.links.new(tex.outputs['Alpha'], mixa.inputs[0])
    else:
        mixa.inputs[0].default_value = 1
    emis.inputs['Strength'].default_value = 1.0
    nt.links.new(emis.outputs[0], mix.inputs[1]); nt.links.new(diff.outputs[0], mix.inputs[2])
    nt.links.new(transp.outputs[0], mixa.inputs[1]); nt.links.new(mix.outputs[0], mixa.inputs[2])
    nt.links.new(mixa.outputs[0], outn.inputs['Surface'])

arm = next((o for o in bpy.data.objects if o.type == 'ARMATURE'), None)
if arm and pose != 't':
    def rot(names, e):
        for n in names:
            pb = arm.pose.bones.get(n)
            if pb:
                pb.rotation_mode = 'XYZ'; pb.rotation_euler = Euler(e); return
    if pose == 'a':
        rot(['J_Bip_L_UpperArm'], (0, 0, 1.1)); rot(['J_Bip_R_UpperArm'], (0, 0, -1.1))
    bpy.context.view_layer.update()

pose_keys = [None]
if len(argv) > 5:   # posed skeletons from game_check.mjs / clip_dump.mjs: argv[5] = json, argv[6] = key[,key...]
    import json
    from mathutils import Matrix
    pose_data = json.load(open(argv[5]))
    pose_keys = argv[6].split(',')
    Cm = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))
    rows = lambda a: Matrix([a[0:4], a[4:8], a[8:12], a[12:16]])


cam_offset = Vector((0, 0, 0))
cam_yaw = 0.0
if len(argv) > 5 and 'world' in pose_data:      # static colliders of the game world (tools/game_check.mjs)
    wmat = bpy.data.materials.new('world'); wmat.use_nodes = True
    wmat.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.25, 0.42, 0.5, 1)
    for i, m in enumerate(pose_data['world']):
        me = bpy.data.meshes.new('box%d' % i)
        import bmesh
        bm = bmesh.new(); bmesh.ops.create_cube(bm, size=1.0); bm.to_mesh(me); bm.free()
        ob = bpy.data.objects.new('box%d' % i, me); sc.collection.objects.link(ob)
        ob.matrix_world = Cm @ rows(m) @ Cm.inverted()
        me.materials.append(wmat)


def apply_pose(key):
    global cam_offset, cam_yaw
    posed, rest = pose_data[key], pose_data['rest']
    cam_yaw = posed.get('yaw', 0.0)
    hp, hr = rows(posed['bones']['J_Bip_C_Hips']).translation, rows(rest['bones']['J_Bip_C_Hips']).translation
    cam_offset = Cm.to_3x3() @ (hp - hr)
    for bone in arm.data.bones:           # parents first
        if bone.name not in posed['bones']:
            continue
        delta = Cm @ (rows(posed['bones'][bone.name]) @ rows(rest['bones'][bone.name]).inverted()) @ Cm.inverted()
        arm.pose.bones[bone.name].matrix = delta @ bone.matrix_local
        bpy.context.view_layer.update()
    for o in bpy.data.objects:
        if o.type == 'MESH' and o.data.shape_keys and 'Face' in o.name:
            for kb, v in zip(o.data.shape_keys.key_blocks[1:], posed['morphs']):
                kb.value = v


sun = bpy.data.objects.new('sun', bpy.data.lights.new('sun', 'SUN')); sc.collection.objects.link(sun)
sun.data.energy = 2.5
cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); sc.collection.objects.link(cam); sc.camera = cam
cam.data.lens = 85
# glTF +Z forward / +Y up  ->  Blender -Y forward / +Z up.  VRM0 faces -Z in glTF => +Y in Blender.
VIEWS = {  # (cam xyz), (target xyz) in glTF-ish "character faces +front" coords: x right(of viewer), y up, z toward viewer
    'front': ((0, 0.83, 6.2), (0, 0.83, 0)), 'back': ((0, 0.83, -6.2), (0, 0.83, 0)),
    'left': ((6.2, 0.83, 0), (0, 0.83, 0)), 'right': ((-6.2, 0.83, 0), (0, 0.83, 0)),
    'q3': ((3.6, 1.0, 5.0), (0, 0.83, 0)), 'q3b': ((-3.6, 1.1, -5.0), (0, 0.83, 0)),
    'face': ((0, 1.38, 1.5), (0, 1.38, 0)), 'faceq': ((0.8, 1.4, 1.3), (0, 1.38, 0)), 'facel': ((1.5, 1.38, 0.1), (0, 1.38, 0)),
    'faceb': ((-0.6, 1.45, -1.4), (0, 1.38, 0)), 'top': ((0, 3.6, 1.2), (0, 1.3, 0)),
    'bust': ((0.3, 1.3, 2.6), (0, 1.2, 0)), 'bustb': ((-0.5, 1.3, -2.6), (0, 1.2, 0)), 'bustl': ((2.2, 1.25, 1.3), (0, 1.2, 0)), 'bustr': ((-2.2, 1.25, 1.3), (0, 1.2, 0)),
    'legsl': ((4.2, 0.75, 0.25), (0, 0.5, 0.1)), 'legsr': ((-4.2, 0.75, 0.25), (0, 0.5, 0.1)),
    'legsxf': ((2.3, 0.5, 0.25), (0, 0.38, 0)), 'legsxb': ((-2.3, 0.6, 0.25), (0, 0.38, 0)), 'legszf': ((0.25, 0.5, 2.3), (0, 0.38, 0)), 'legszb': ((0.25, 0.6, -2.3), (0, 0.38, 0)),
    'legsF': ((0.25, 0.55, 2.3), (0, 0.4, 0)), 'legsB': ((0.25, 0.65, -2.3), (0, 0.4, 0)), 'legsL': ((2.3, 0.55, 0.15), (0, 0.4, 0.05)), 'bodyL': ((4.6, 0.9, 0.2), (0, 0.8, 0.1)),
    'floor': ((0, 3.3, 0.02), (0, 0.2, 0)),       # straight down at the feet (with a fixed camera: how the feet step round in a turn)
    'legs': ((0.7, 0.5, 3.8), (0, 0.45, 0)), 'feet': ((1.0, 0.4, 1.7), (0, 0.1, 0)), 'hand': ((0.3, 0.95, 1.2), (0.62, 0.95, 0)),
}
flip = -1 if os.environ.get('VRM1') else 1   # VRM0 models face glTF -Z
def conv(p):  # preview coords -> Blender
    x, y, z = p
    return Vector((x * flip, -z * flip * -1 * -1, y)) if False else Vector((-x * flip, z * flip, y))
for key in pose_keys:
  if key is not None:
    apply_pose(key)
  for v in views:
      c, t = VIEWS[v.rstrip('@')]
      if v.endswith('@'):       # relative to where she is heading: 'left@' is always the view from her left side
          cy, sy = math.cos(cam_yaw), math.sin(cam_yaw)
          ry = lambda p: (p[0] * cy + p[2] * sy, p[1], -p[0] * sy + p[2] * cy)
          c, t = ry(c), ry(t)
          cam.data.clip_start = max(0.1, (Vector(c) - Vector(t)).length - 1.3)     # see through whatever stands between
      cam.location = conv(c) + cam_offset
      d = conv(t) + cam_offset - cam.location
      cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
      sun.rotation_euler = (d + Vector((0.3, 0.2, -0.6)) * d.length * 0.3).to_track_quat('-Z', 'Y').to_euler()
      sc.render.filepath = f'{out}_{v}.png' if key is None else f'{out}_{key}_{v}.png'
      bpy.ops.render.render(write_still=True)
      print('wrote', sc.render.filepath)

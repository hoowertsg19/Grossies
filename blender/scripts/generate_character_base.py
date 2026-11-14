"""Procedural Blender 5.3 generator for the Grossie HQ articulated construction character.

Outputs:
  - blender/sources/character_base.blend
  - public/assets/models/character_base.glb (with CharacterRig armature, PBR ABS materials,
    configurable role accessories, and 11 baked animation clips).
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

SCRIPT_DIR = Path(__file__).resolve().parent
BLENDER_DIR = SCRIPT_DIR.parent
ROOT_DIR = BLENDER_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))

from common_bricks import (  # noqa: E402
    add_bevel_to_bmesh,
    add_stud_to_bmesh,
    assign_material,
    bind_object_to_bone,
    create_abs_material,
    create_beveled_box,
    create_cylinder_part,
    create_textured_abs_material,
    ensure_collection,
    export_glb,
    link_object,
    reset_scene,
    set_smooth_with_sharp_edges,
)
from generate_textures import generate_all_textures  # noqa: E402


def build_head_mesh(
    name: str,
    face_material: bpy.types.Material,
    collection: bpy.types.Collection,
) -> bpy.types.Object:
    """Cylindrical construction toy head with rounded rims, top stud, and clean front face UV."""
    bm = bmesh.new()
    radius = 0.285
    height = 0.46
    z_center = 1.83
    z_bot = z_center - height * 0.5
    z_top = z_center + height * 0.5

    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=32,
        radius1=radius,
        radius2=radius,
        depth=height,
        matrix=Matrix.Translation((0.0, 0.0, z_center)),
    )
    cap_edges = [
        e
        for e in bm.edges
        if abs(e.verts[0].co.z - e.verts[1].co.z) < 1e-4
        and (abs(e.verts[0].co.z - z_top) < 1e-3 or abs(e.verts[0].co.z - z_bot) < 1e-3)
    ]
    if cap_edges:
        bmesh.ops.bevel(
            bm,
            geom=cap_edges,
            offset=0.055,
            offset_type="OFFSET",
            segments=4,
            profile=0.5,
            affect="EDGES",
            clamp_overlap=True,
        )

    # Top cylindrical stud (authentic brick interface)
    add_stud_to_bmesh(
        bm,
        center_xy=(0.0, 0.0),
        base_z=z_top - 0.004,
        radius=0.145,
        height=0.095,
        segments=24,
    )

    uv_layer = bm.loops.layers.uv.new("UVMap")
    for face in bm.faces:
        # Check if face lies on front/side cylinder wall where printed face lives
        centroid = face.calc_center_median()
        is_front_wall = centroid.y < 0.04 and abs(face.normal.z) < 0.55 and centroid.z <= z_top + 0.01
        for loop in face.loops:
            co = loop.vert.co
            if is_front_wall:
                angle = math.atan2(co.x, max(1e-4, -co.y))
                u = 0.5 + angle / (2.0 * math.pi)
                v = max(0.02, min(0.98, (co.z - z_bot) / height))
                loop[uv_layer].uv = (u, v)
            else:
                # Map non-face regions cleanly to pure yellow ABS area near image corner
                loop[uv_layer].uv = (0.04, 0.04)

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    assign_material(obj, face_material)
    return obj


def build_torso_mesh(
    name: str,
    torso_material: bpy.types.Material,
    collection: bpy.types.Collection,
) -> bpy.types.Object:
    """Trapezoidal beveled construction torso (wider waist, narrower shoulders)."""
    bm = bmesh.new()
    z_bot = 0.86
    z_top = 1.48
    w_bot = 0.36
    w_top = 0.27
    d_bot = 0.19
    d_top = 0.165

    verts = [
        bm.verts.new((-w_bot, -d_bot, z_bot)),
        bm.verts.new((w_bot, -d_bot, z_bot)),
        bm.verts.new((w_bot, d_bot, z_bot)),
        bm.verts.new((-w_bot, d_bot, z_bot)),
        bm.verts.new((-w_top, -d_top, z_top)),
        bm.verts.new((w_top, -d_top, z_top)),
        bm.verts.new((w_top, d_top, z_top)),
        bm.verts.new((-w_top, d_top, z_top)),
    ]
    faces = [
        (0, 3, 2, 1),
        (4, 5, 6, 7),
        (0, 1, 5, 4),
        (1, 2, 6, 5),
        (2, 3, 7, 6),
        (3, 0, 4, 7),
    ]
    for f in faces:
        bm.faces.new([verts[i] for i in f])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    add_bevel_to_bmesh(bm, offset=0.025, segments=3)

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    assign_material(obj, torso_material)
    return obj


def build_arm_mesh(
    name: str,
    side: int,  # +1 for Left (+X), -1 for Right (-X)
    material: bpy.types.Material,
    collection: bpy.types.Collection,
) -> bpy.types.Object:
    """Articulated tubular construction arm with shoulder ball and gentle elbow curvature."""
    bm = bmesh.new()
    shoulder = Vector((side * 0.32, 0.0, 1.38))
    elbow = Vector((side * 0.42, -0.02, 1.15))
    wrist = Vector((side * 0.43, -0.07, 0.94))

    # Shoulder socket sphere
    bmesh.ops.create_uvsphere(
        bm,
        u_segments=16,
        v_segments=12,
        radius=0.095,
        matrix=Matrix.Translation(shoulder),
    )

    # Upper arm segment
    up_dir = (elbow - shoulder)
    up_mid = (shoulder + elbow) * 0.5
    up_rot = Vector((0, 0, 1)).rotation_difference(up_dir.normalized()).to_matrix().to_4x4()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=18,
        radius1=0.088,
        radius2=0.082,
        depth=up_dir.length,
        matrix=Matrix.Translation(up_mid) @ up_rot,
    )

    # Elbow sphere
    bmesh.ops.create_uvsphere(
        bm,
        u_segments=16,
        v_segments=12,
        radius=0.084,
        matrix=Matrix.Translation(elbow),
    )

    # Forearm segment
    lo_dir = (wrist - elbow)
    lo_mid = (elbow + wrist) * 0.5
    lo_rot = Vector((0, 0, 1)).rotation_difference(lo_dir.normalized()).to_matrix().to_4x4()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=18,
        radius1=0.082,
        radius2=0.076,
        depth=lo_dir.length,
        matrix=Matrix.Translation(lo_mid) @ lo_rot,
    )

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    assign_material(obj, material)
    return obj


def build_claw_hand_mesh(
    name: str,
    side: int,
    material: bpy.types.Material,
    collection: bpy.types.Collection,
) -> bpy.types.Object:
    """Authentic C-shaped construction figure gripper hand with wrist peg."""
    bm = bmesh.new()
    wrist_pos = Vector((side * 0.43, -0.07, 0.94))

    # Wrist peg
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=14,
        radius1=0.046,
        radius2=0.046,
        depth=0.09,
        matrix=Matrix.Translation(wrist_pos + Vector((0.0, -0.01, -0.03))),
    )

    # C-claw arc built from extruded cross-section ring segments around X axis (opening faces -Y)
    claw_center = wrist_pos + Vector((0.0, -0.035, -0.145))
    r_inner = 0.068
    r_outer = 0.115
    half_width = 0.038
    arc_steps = 14
    start_ang = math.radians(-125)
    end_ang = math.radians(125)

    rings: list[list[bmesh.types.BMVert]] = []
    for i in range(arc_steps + 1):
        t = i / arc_steps
        # Center of arc at +Y (back) so opening gap faces -Y (front)
        a = start_ang + (end_ang - start_ang) * t + math.pi
        cy = math.cos(a)
        cz = math.sin(a)
        v0 = bm.verts.new((claw_center.x - half_width, claw_center.y + cy * r_inner, claw_center.z + cz * r_inner))
        v1 = bm.verts.new((claw_center.x + half_width, claw_center.y + cy * r_inner, claw_center.z + cz * r_inner))
        v2 = bm.verts.new((claw_center.x + half_width, claw_center.y + cy * r_outer, claw_center.z + cz * r_outer))
        v3 = bm.verts.new((claw_center.x - half_width, claw_center.y + cy * r_outer, claw_center.z + cz * r_outer))
        rings.append([v0, v1, v2, v3])

    for i in range(arc_steps):
        r0 = rings[i]
        r1 = rings[i + 1]
        for k in range(4):
            kn = (k + 1) % 4
            bm.faces.new((r0[k], r0[kn], r1[kn], r1[k]))
    # Cap both C-claw tips
    bm.faces.new(tuple(reversed(rings[0])))
    bm.faces.new(tuple(rings[-1]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    add_bevel_to_bmesh(bm, offset=0.008, segments=2)

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    assign_material(obj, material)
    return obj


def build_leg_mesh(
    name: str,
    side: int,
    material: bpy.types.Material,
    collection: bpy.types.Collection,
) -> bpy.types.Object:
    """Articulated construction figure leg with hip drum, column, and stepped foot."""
    bm = bmesh.new()
    x_center = side * 0.185

    # Hip pivot drum
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=20,
        radius1=0.145,
        radius2=0.145,
        depth=0.29,
        matrix=Matrix.Translation((x_center, 0.0, 0.64)) @ Matrix.Rotation(math.pi * 0.5, 4, "Y"),
    )

    # Leg shaft
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((x_center, 0.0, 0.36)) @ Matrix.Diagonal((0.30, 0.30, 0.56, 1.0)),
    )

    # Foot front toe extension (-Y)
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((x_center, -0.09, 0.075)) @ Matrix.Diagonal((0.30, 0.38, 0.15, 1.0)),
    )

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    add_bevel_to_bmesh(bm, offset=0.012, segments=2)

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    assign_material(obj, material)
    return obj


def build_accessories(
    armature_obj: bpy.types.Object,
    collection: bpy.types.Collection,
    mats: dict[str, bpy.types.Material],
) -> list[bpy.types.Object]:
    """Create configurable role headgear and tool props bound to accessory bones."""
    accessories: list[bpy.types.Object] = []

    # 1. Astra: Director Crown / Visor Crest
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=24,
        radius1=0.315,
        radius2=0.33,
        depth=0.12,
        matrix=Matrix.Translation((0.0, 0.0, 2.04)),
    )
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((0.0, -0.27, 2.10)) @ Matrix.Diagonal((0.24, 0.10, 0.14, 1.0)),
    )
    add_bevel_to_bmesh(bm, offset=0.012, segments=2)
    mesh = bpy.data.meshes.new("Accessory_Crown")
    bm.to_mesh(mesh)
    bm.free()
    crown = bpy.data.objects.new("Accessory_Crown", mesh)
    link_object(crown, collection)
    set_smooth_with_sharp_edges(crown)
    assign_material(crown, mats["accent_gold"])
    bind_object_to_bone(crown, armature_obj, "accessory_head")
    accessories.append(crown)

    # 2. Sol: Architect Cap with Visor Brim
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=24,
        radius1=0.315,
        radius2=0.29,
        depth=0.14,
        matrix=Matrix.Translation((0.0, 0.01, 2.08)),
    )
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((0.0, -0.31, 2.03)) @ Matrix.Diagonal((0.46, 0.24, 0.045, 1.0)),
    )
    add_bevel_to_bmesh(bm, offset=0.01, segments=2)
    mesh = bpy.data.meshes.new("Accessory_VisorHat")
    bm.to_mesh(mesh)
    bm.free()
    hat = bpy.data.objects.new("Accessory_VisorHat", mesh)
    link_object(hat, collection)
    set_smooth_with_sharp_edges(hat)
    assign_material(hat, mats["accent_orange"])
    bind_object_to_bone(hat, armature_obj, "accessory_head")
    accessories.append(hat)

    # 3. Luna: Explorer Scout Goggles
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=24,
        radius1=0.305,
        radius2=0.305,
        depth=0.08,
        matrix=Matrix.Translation((0.0, 0.0, 1.98)),
    )
    for sx in (-0.11, 0.11):
        bmesh.ops.create_cone(
            bm,
            cap_ends=True,
            segments=18,
            radius1=0.085,
            radius2=0.085,
            depth=0.09,
            matrix=Matrix.Translation((sx, -0.30, 1.98)) @ Matrix.Rotation(math.pi * 0.5, 4, "X"),
        )
    add_bevel_to_bmesh(bm, offset=0.008, segments=2)
    mesh = bpy.data.meshes.new("Accessory_Goggles")
    bm.to_mesh(mesh)
    bm.free()
    goggles = bpy.data.objects.new("Accessory_Goggles", mesh)
    link_object(goggles, collection)
    set_smooth_with_sharp_edges(goggles)
    assign_material(goggles, mats["accent_cyan"])
    bind_object_to_bone(goggles, armature_obj, "accessory_head")
    accessories.append(goggles)

    # 4. Terra: Developer Tech Cap
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(
        bm,
        u_segments=22,
        v_segments=12,
        radius=0.315,
        matrix=Matrix.Translation((0.0, 0.0, 1.96)) @ Matrix.Diagonal((1.0, 1.0, 0.65, 1.0)),
    )
    # Remove lower dome verts
    for v in list(bm.verts):
        if v.co.z < 1.97:
            bm.verts.remove(v)
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((0.0, -0.29, 1.985)) @ Matrix.Diagonal((0.40, 0.20, 0.04, 1.0)),
    )
    add_bevel_to_bmesh(bm, offset=0.008, segments=2)
    mesh = bpy.data.meshes.new("Accessory_TechCap")
    bm.to_mesh(mesh)
    bm.free()
    cap = bpy.data.objects.new("Accessory_TechCap", mesh)
    link_object(cap, collection)
    set_smooth_with_sharp_edges(cap)
    assign_material(cap, mats["accent_green"])
    bind_object_to_bone(cap, armature_obj, "accessory_head")
    accessories.append(cap)

    # 5. Argon: Comms Headset + Mic Boom
    bm = bmesh.new()
    # Top arch
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((0.0, 0.0, 2.13)) @ Matrix.Diagonal((0.64, 0.07, 0.05, 1.0)),
    )
    for sx in (-0.31, 0.31):
        bmesh.ops.create_cone(
            bm,
            cap_ends=True,
            segments=16,
            radius1=0.095,
            radius2=0.095,
            depth=0.07,
            matrix=Matrix.Translation((sx, 0.0, 1.85)) @ Matrix.Rotation(math.pi * 0.5, 4, "Y"),
        )
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((-0.26, -0.18, 1.76)) @ Matrix.Diagonal((0.03, 0.24, 0.03, 1.0)),
    )
    add_bevel_to_bmesh(bm, offset=0.007, segments=2)
    mesh = bpy.data.meshes.new("Accessory_Headset")
    bm.to_mesh(mesh)
    bm.free()
    headset = bpy.data.objects.new("Accessory_Headset", mesh)
    link_object(headset, collection)
    set_smooth_with_sharp_edges(headset)
    assign_material(headset, mats["accent_aqua"])
    bind_object_to_bone(headset, armature_obj, "accessory_head")
    accessories.append(headset)

    # 6. Verifier: QA Safety Visor Helmet
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=24,
        radius1=0.335,
        radius2=0.30,
        depth=0.22,
        matrix=Matrix.Translation((0.0, 0.02, 2.04)),
    )
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((0.0, -0.30, 1.94)) @ Matrix.Diagonal((0.46, 0.09, 0.14, 1.0)),
    )
    add_bevel_to_bmesh(bm, offset=0.01, segments=2)
    mesh = bpy.data.meshes.new("Accessory_QAHelmet")
    bm.to_mesh(mesh)
    bm.free()
    helmet = bpy.data.objects.new("Accessory_QAHelmet", mesh)
    link_object(helmet, collection)
    set_smooth_with_sharp_edges(helmet)
    assign_material(helmet, mats["accent_rose"])
    bind_object_to_bone(helmet, armature_obj, "accessory_head")
    accessories.append(helmet)

    # 7. Hand Prop: Holographic Brick ToolPad
    pad = create_beveled_box(
        "Accessory_ToolPad",
        size=(0.24, 0.035, 0.30),
        location=(-0.43, -0.22, 0.78),
        bevel=0.008,
        material=mats["screen_cyan"],
        collection=collection,
    )
    bind_object_to_bone(pad, armature_obj, "accessory_hand_R")
    accessories.append(pad)

    return accessories


def create_character_armature(collection: bpy.types.Collection) -> bpy.types.Object:
    """Create the standardized articulated CharacterRig skeleton."""
    arm_data = bpy.data.armatures.new("CharacterRigData")
    arm_obj = bpy.data.objects.new("CharacterRig", arm_data)
    link_object(arm_obj, collection)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.object.mode_set(mode="EDIT")

    eb = arm_data.edit_bones

    def add_bone(
        name: str,
        head: tuple[float, float, float],
        tail: tuple[float, float, float],
        parent: bpy.types.EditBone | None = None,
    ) -> bpy.types.EditBone:
        b = eb.new(name)
        b.head = head
        b.tail = tail
        if parent is not None:
            b.parent = parent
        return b

    root = add_bone("root", (0.0, 0.0, 0.0), (0.0, 0.0, 0.25))
    hips = add_bone("hips", (0.0, 0.0, 0.72), (0.0, 0.0, 0.86), root)
    torso = add_bone("torso", (0.0, 0.0, 0.86), (0.0, 0.0, 1.54), hips)
    head = add_bone("head", (0.0, 0.0, 1.54), (0.0, 0.0, 2.15), torso)

    arm_l = add_bone("arm_L", (0.32, 0.0, 1.38), (0.43, -0.07, 0.94), torso)
    add_bone("hand_L", (0.43, -0.07, 0.94), (0.43, -0.10, 0.74), arm_l)

    arm_r = add_bone("arm_R", (-0.32, 0.0, 1.38), (-0.43, -0.07, 0.94), torso)
    hand_r = add_bone("hand_R", (-0.43, -0.07, 0.94), (-0.43, -0.10, 0.74), arm_r)

    add_bone("leg_L", (0.185, 0.0, 0.68), (0.185, 0.0, 0.04), hips)
    add_bone("leg_R", (-0.185, 0.0, 0.68), (-0.185, 0.0, 0.04), hips)

    add_bone("accessory_head", (0.0, 0.0, 1.98), (0.0, 0.0, 2.24), head)
    add_bone("accessory_hand_R", (-0.43, -0.15, 0.78), (-0.43, -0.32, 0.78), hand_r)

    bpy.ops.object.mode_set(mode="OBJECT")
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = "XYZ"
    return arm_obj


def key_pose(
    arm_obj: bpy.types.Object,
    frame: int,
    bone_poses: dict[str, tuple[tuple[float, float, float] | None, tuple[float, float, float] | None]],
) -> None:
    """Set location/rotation_euler (in degrees) and keyframe on specified pose bones."""
    for pb in arm_obj.pose.bones:
        pb.location = (0.0, 0.0, 0.0)
        pb.rotation_euler = (0.0, 0.0, 0.0)

    for bone_name, (loc, rot_deg) in bone_poses.items():
        pb = arm_obj.pose.bones.get(bone_name)
        if pb is None:
            continue
        if loc is not None:
            pb.location = loc
        if rot_deg is not None:
            pb.rotation_euler = Euler(tuple(math.radians(a) for a in rot_deg), "XYZ")

    for pb in arm_obj.pose.bones:
        pb.keyframe_insert(data_path="location", frame=frame)
        pb.keyframe_insert(data_path="rotation_euler", frame=frame)


def build_action(
    arm_obj: bpy.types.Object,
    name: str,
    keyframes: list[tuple[int, dict[str, tuple[tuple[float, float, float] | None, tuple[float, float, float] | None]]]],
) -> None:
    if arm_obj.animation_data is None:
        arm_obj.animation_data_create()
    action = bpy.data.actions.new(name=name)
    arm_obj.animation_data.action = action

    for frame, poses in keyframes:
        key_pose(arm_obj, frame, poses)

    track = arm_obj.animation_data.nla_tracks.new()
    track.name = name
    strip = track.strips.new(name, keyframes[0][0], action)
    strip.action_frame_start = keyframes[0][0]
    strip.action_frame_end = keyframes[-1][0]
    arm_obj.animation_data.action = None


def create_all_animations(arm_obj: bpy.types.Object) -> None:
    """Bake all 11 Grossie animation state clips onto CharacterRig."""
    # 1. Idle (gentle breathing & head scan)
    build_action(
        arm_obj,
        "Idle",
        [
            (1, {"hips": ((0, 0, 0), (0, 0, 0)), "torso": (None, (0, 0, 0)), "head": (None, (0, 0, -4)), "arm_L": (None, (4, 0, 5)), "arm_R": (None, (4, 0, -5))}),
            (25, {"hips": ((0, 0, 0.015), (0, 0, 0)), "torso": (None, (-2, 0, 0)), "head": (None, (-2, 0, 6)), "arm_L": (None, (2, 0, 7)), "arm_R": (None, (2, 0, -7))}),
            (49, {"hips": ((0, 0, 0), (0, 0, 0)), "torso": (None, (0, 0, 0)), "head": (None, (0, 0, -4)), "arm_L": (None, (4, 0, 5)), "arm_R": (None, (4, 0, -5))}),
        ],
    )

    # 2. Walk (opposite arm/leg swing with bouncy brick cadence)
    build_action(
        arm_obj,
        "Walk",
        [
            (1, {"hips": ((0, 0, 0.02), (0, 0, 0)), "torso": (None, (4, 0, -5)), "leg_L": (None, (30, 0, 0)), "leg_R": (None, (-30, 0, 0)), "arm_L": (None, (-26, 0, 6)), "arm_R": (None, (26, 0, -6))}),
            (9, {"hips": ((0, 0, 0.07), (0, 0, 0)), "torso": (None, (2, 0, 0)), "leg_L": (None, (0, 0, 0)), "leg_R": (None, (0, 0, 0)), "arm_L": (None, (0, 0, 6)), "arm_R": (None, (0, 0, -6))}),
            (17, {"hips": ((0, 0, 0.02), (0, 0, 0)), "torso": (None, (4, 0, 5)), "leg_L": (None, (-30, 0, 0)), "leg_R": (None, (30, 0, 0)), "arm_L": (None, (26, 0, 6)), "arm_R": (None, (-26, 0, -6))}),
            (25, {"hips": ((0, 0, 0.07), (0, 0, 0)), "torso": (None, (2, 0, 0)), "leg_L": (None, (0, 0, 0)), "leg_R": (None, (0, 0, 0)), "arm_L": (None, (0, 0, 6)), "arm_R": (None, (0, 0, -6))}),
            (33, {"hips": ((0, 0, 0.02), (0, 0, 0)), "torso": (None, (4, 0, -5)), "leg_L": (None, (30, 0, 0)), "leg_R": (None, (-30, 0, 0)), "arm_L": (None, (-26, 0, 6)), "arm_R": (None, (26, 0, -6))}),
        ],
    )

    # 3. Typing (seated forward, alternating rapid hand keystrokes)
    build_action(
        arm_obj,
        "Typing",
        [
            (1, {"hips": ((0, 0.06, -0.20), (0, 0, 0)), "leg_L": (None, (-82, 0, 0)), "leg_R": (None, (-82, 0, 0)), "torso": (None, (8, 0, 0)), "head": (None, (6, 0, -4)), "arm_L": (None, (-68, -10, 0)), "arm_R": (None, (-58, 10, 0)), "hand_L": (None, (-16, 0, 0)), "hand_R": (None, (8, 0, 0))}),
            (7, {"hips": ((0, 0.06, -0.20), (0, 0, 0)), "leg_L": (None, (-82, 0, 0)), "leg_R": (None, (-82, 0, 0)), "torso": (None, (10, 0, 0)), "head": (None, (8, 0, 3)), "arm_L": (None, (-56, -10, 0)), "arm_R": (None, (-72, 10, 0)), "hand_L": (None, (10, 0, 0)), "hand_R": (None, (-18, 0, 0))}),
            (13, {"hips": ((0, 0.06, -0.20), (0, 0, 0)), "leg_L": (None, (-82, 0, 0)), "leg_R": (None, (-82, 0, 0)), "torso": (None, (8, 0, 0)), "head": (None, (6, 0, -3)), "arm_L": (None, (-70, -8, 0)), "arm_R": (None, (-56, 8, 0)), "hand_L": (None, (-14, 0, 0)), "hand_R": (None, (8, 0, 0))}),
            (19, {"hips": ((0, 0.06, -0.20), (0, 0, 0)), "leg_L": (None, (-82, 0, 0)), "leg_R": (None, (-82, 0, 0)), "torso": (None, (9, 0, 0)), "head": (None, (7, 0, 4)), "arm_L": (None, (-55, -10, 0)), "arm_R": (None, (-70, 10, 0)), "hand_L": (None, (8, 0, 0)), "hand_R": (None, (-16, 0, 0))}),
            (25, {"hips": ((0, 0.06, -0.20), (0, 0, 0)), "leg_L": (None, (-82, 0, 0)), "leg_R": (None, (-82, 0, 0)), "torso": (None, (8, 0, 0)), "head": (None, (6, 0, -4)), "arm_L": (None, (-68, -10, 0)), "arm_R": (None, (-58, 10, 0)), "hand_L": (None, (-16, 0, 0)), "hand_R": (None, (8, 0, 0))}),
        ],
    )

    # 4. AwaitingApproval (standing alert, waving right arm for operator review)
    build_action(
        arm_obj,
        "AwaitingApproval",
        [
            (1, {"torso": (None, (-4, 0, 0)), "head": (None, (-4, 8, -5)), "arm_R": (None, (-142, 0, -18)), "hand_R": (None, (0, 0, -12)), "arm_L": (None, (-18, 0, 10))}),
            (21, {"torso": (None, (-6, 0, 0)), "head": (None, (-6, -8, 5)), "arm_R": (None, (-158, 0, -32)), "hand_R": (None, (0, 0, 14)), "arm_L": (None, (-12, 0, 14))}),
            (41, {"torso": (None, (-4, 0, 0)), "head": (None, (-4, 8, -5)), "arm_R": (None, (-142, 0, -18)), "hand_R": (None, (0, 0, -12)), "arm_L": (None, (-18, 0, 10))}),
        ],
    )

    # 5. Thinking (right hand near chin, pondering head tilt)
    build_action(
        arm_obj,
        "Thinking",
        [
            (1, {"torso": (None, (3, 4, 0)), "head": (None, (-8, 10, 8)), "arm_R": (None, (-112, 24, 14)), "hand_R": (None, (-18, 0, 0)), "arm_L": (None, (-36, -18, -12))}),
            (25, {"torso": (None, (5, -3, 0)), "head": (None, (-12, 12, 12)), "arm_R": (None, (-116, 26, 16)), "hand_R": (None, (-22, 0, 0)), "arm_L": (None, (-32, -16, -10))}),
            (49, {"torso": (None, (3, 4, 0)), "head": (None, (-8, 10, 8)), "arm_R": (None, (-112, 24, 14)), "hand_R": (None, (-18, 0, 0)), "arm_L": (None, (-36, -18, -12))}),
        ],
    )

    # 6. Reviewing (holding tablet level, scanning left-to-right)
    build_action(
        arm_obj,
        "Reviewing",
        [
            (1, {"torso": (None, (5, 0, 0)), "head": (None, (12, 0, -14)), "arm_R": (None, (-66, 14, 0)), "arm_L": (None, (-58, -12, 0))}),
            (21, {"torso": (None, (5, 0, 0)), "head": (None, (12, 0, 14)), "arm_R": (None, (-68, 12, 0)), "arm_L": (None, (-60, -14, 0))}),
            (41, {"torso": (None, (5, 0, 0)), "head": (None, (12, 0, -14)), "arm_R": (None, (-66, 14, 0)), "arm_L": (None, (-58, -12, 0))}),
        ],
    )

    # 7. Handoff (stepping forward extending right hand smoothly)
    build_action(
        arm_obj,
        "Handoff",
        [
            (1, {"torso": (None, (6, 0, 0)), "head": (None, (2, 0, 0)), "arm_R": (None, (-54, 8, -4)), "arm_L": (None, (14, 0, 10)), "leg_L": (None, (12, 0, 0)), "leg_R": (None, (-12, 0, 0))}),
            (19, {"torso": (None, (12, 0, -8)), "head": (None, (-2, 0, 4)), "arm_R": (None, (-92, 6, 0)), "hand_R": (None, (-10, 0, 0)), "arm_L": (None, (22, 0, 12)), "leg_L": (None, (18, 0, 0)), "leg_R": (None, (-16, 0, 0))}),
            (37, {"torso": (None, (6, 0, 0)), "head": (None, (2, 0, 0)), "arm_R": (None, (-54, 8, -4)), "arm_L": (None, (14, 0, 10)), "leg_L": (None, (12, 0, 0)), "leg_R": (None, (-12, 0, 0))}),
        ],
    )

    # 8. Sitting (relaxed seated posture at workstation)
    build_action(
        arm_obj,
        "Sitting",
        [
            (1, {"hips": ((0, 0.06, -0.20), (0, 0, 0)), "leg_L": (None, (-82, 0, 0)), "leg_R": (None, (-82, 0, 0)), "torso": (None, (2, 0, 0)), "head": (None, (3, 0, -4)), "arm_L": (None, (-38, 0, 8)), "arm_R": (None, (-38, 0, -8))}),
            (25, {"hips": ((0, 0.06, -0.19), (0, 0, 0)), "leg_L": (None, (-82, 0, 0)), "leg_R": (None, (-82, 0, 0)), "torso": (None, (0, 0, 0)), "head": (None, (1, 0, 5)), "arm_L": (None, (-34, 0, 10)), "arm_R": (None, (-34, 0, -10))}),
            (49, {"hips": ((0, 0.06, -0.20), (0, 0, 0)), "leg_L": (None, (-82, 0, 0)), "leg_R": (None, (-82, 0, 0)), "torso": (None, (2, 0, 0)), "head": (None, (3, 0, -4)), "arm_L": (None, (-38, 0, 8)), "arm_R": (None, (-38, 0, -8))}),
        ],
    )

    # 9. Celebrating (joyful hop + arms raised in victory V)
    build_action(
        arm_obj,
        "Celebrating",
        [
            (1, {"hips": ((0, 0, 0.0), (0, 0, 0)), "torso": (None, (-4, 0, 0)), "head": (None, (-10, 0, 0)), "arm_L": (None, (-150, 0, 22)), "arm_R": (None, (-150, 0, -22))}),
            (9, {"hips": ((0, 0, 0.16), (0, 0, 0)), "torso": (None, (-8, 0, 0)), "head": (None, (-16, 6, 0)), "arm_L": (None, (-168, 0, 30)), "arm_R": (None, (-168, 0, -30)), "leg_L": (None, (12, 0, 0)), "leg_R": (None, (12, 0, 0))}),
            (17, {"hips": ((0, 0, 0.0), (0, 0, 0)), "torso": (None, (-4, 0, 0)), "head": (None, (-10, 0, 0)), "arm_L": (None, (-146, 0, 18)), "arm_R": (None, (-146, 0, -18))}),
            (25, {"hips": ((0, 0, 0.14), (0, 0, 0)), "torso": (None, (-8, 0, 0)), "head": (None, (-16, -6, 0)), "arm_L": (None, (-168, 0, 30)), "arm_R": (None, (-168, 0, -30)), "leg_L": (None, (10, 0, 0)), "leg_R": (None, (10, 0, 0))}),
            (33, {"hips": ((0, 0, 0.0), (0, 0, 0)), "torso": (None, (-4, 0, 0)), "head": (None, (-10, 0, 0)), "arm_L": (None, (-150, 0, 22)), "arm_R": (None, (-150, 0, -22))}),
        ],
    )

    # 10. Error (alert recoil + rapid warning head shake)
    build_action(
        arm_obj,
        "Error",
        [
            (1, {"torso": (None, (-10, 0, 0)), "head": (None, (-6, 0, -18)), "arm_L": (None, (-72, -28, 32)), "arm_R": (None, (-72, 28, -32))}),
            (8, {"torso": (None, (-14, 0, 0)), "head": (None, (-6, 0, 18)), "arm_L": (None, (-82, -32, 38)), "arm_R": (None, (-82, 32, -38))}),
            (15, {"torso": (None, (-10, 0, 0)), "head": (None, (-6, 0, -16)), "arm_L": (None, (-70, -24, 30)), "arm_R": (None, (-70, 24, -30))}),
            (22, {"torso": (None, (-13, 0, 0)), "head": (None, (-6, 0, 16)), "arm_L": (None, (-80, -30, 36)), "arm_R": (None, (-80, 30, -36))}),
            (29, {"torso": (None, (-10, 0, 0)), "head": (None, (-6, 0, -18)), "arm_L": (None, (-72, -28, 32)), "arm_R": (None, (-72, 28, -32))}),
        ],
    )

    # 11. Cancelled (slumped shoulders, lowered head, slow exhale)
    build_action(
        arm_obj,
        "Cancelled",
        [
            (1, {"torso": (None, (12, 0, 0)), "head": (None, (18, 0, 0)), "arm_L": (None, (10, 0, -4)), "arm_R": (None, (10, 0, 4))}),
            (25, {"torso": (None, (16, 0, 0)), "head": (None, (24, 0, 4)), "arm_L": (None, (14, 0, -2)), "arm_R": (None, (14, 0, 2))}),
            (49, {"torso": (None, (12, 0, 0)), "head": (None, (18, 0, 0)), "arm_L": (None, (10, 0, -4)), "arm_R": (None, (10, 0, 4))}),
        ],
    )


def generate_character_asset() -> Path:
    reset_scene()
    textures = generate_all_textures(BLENDER_DIR / "textures")
    col = ensure_collection("Grossie_Character")

    mats = {
        "face_neutral": create_textured_abs_material("Mat_Face_Neutral", textures["face_neutral"], roughness=0.16),
        "skin_yellow": create_abs_material("Mat_ABS_Yellow", (0.98, 0.78, 0.18, 1.0), roughness=0.17),
        "torso_base": create_abs_material("Mat_Torso_Base", (0.28, 0.36, 0.88, 1.0), roughness=0.18),
        "collar_dark": create_abs_material("Mat_Collar_Dark", (0.10, 0.12, 0.16, 1.0), roughness=0.24),
        "arm_base": create_abs_material("Mat_Arm_Base", (0.28, 0.36, 0.88, 1.0), roughness=0.18),
        "legs_base": create_abs_material("Mat_Legs_Base", (0.12, 0.17, 0.28, 1.0), roughness=0.22),
        "accent_gold": create_abs_material("Mat_Acc_Gold", (0.92, 0.70, 0.16, 1.0), roughness=0.15, metallic=0.65),
        "accent_orange": create_abs_material("Mat_Acc_Orange", (0.94, 0.44, 0.14, 1.0), roughness=0.18),
        "accent_cyan": create_abs_material("Mat_Acc_Cyan", (0.14, 0.76, 0.94, 1.0), roughness=0.14),
        "accent_green": create_abs_material("Mat_Acc_Green", (0.14, 0.72, 0.48, 1.0), roughness=0.18),
        "accent_aqua": create_abs_material("Mat_Acc_Aqua", (0.16, 0.76, 0.76, 1.0), roughness=0.18),
        "accent_rose": create_abs_material("Mat_Acc_Rose", (0.86, 0.24, 0.44, 1.0), roughness=0.18),
        "screen_cyan": create_abs_material(
            "Mat_ToolPad_Screen",
            (0.08, 0.42, 0.65, 1.0),
            roughness=0.12,
            emission_color=(0.15, 0.78, 1.0, 1.0),
            emission_strength=1.4,
        ),
    }

    arm_obj = create_character_armature(col)

    head_geo = build_head_mesh("Head_Geo", mats["face_neutral"], col)
    neck_geo = create_cylinder_part(
        "Neck_Geo",
        radius1=0.11,
        radius2=0.11,
        depth=0.14,
        location=(0.0, 0.0, 1.54),
        material=mats["skin_yellow"],
        collection=col,
    )
    collar_geo = create_cylinder_part(
        "Collar_Geo",
        radius1=0.15,
        radius2=0.14,
        depth=0.05,
        location=(0.0, 0.0, 1.49),
        material=mats["collar_dark"],
        collection=col,
    )
    torso_geo = build_torso_mesh("Torso_Geo", mats["torso_base"], col)
    arm_l_geo = build_arm_mesh("Arm_L_Geo", +1, mats["arm_base"], col)
    arm_r_geo = build_arm_mesh("Arm_R_Geo", -1, mats["arm_base"], col)
    hand_l_geo = build_claw_hand_mesh("Hand_Claw_L_Geo", +1, mats["skin_yellow"], col)
    hand_r_geo = build_claw_hand_mesh("Hand_Claw_R_Geo", -1, mats["skin_yellow"], col)

    hips_geo = create_beveled_box(
        "Hips_Geo",
        size=(0.68, 0.34, 0.16),
        location=(0.0, 0.0, 0.78),
        bevel=0.014,
        material=mats["legs_base"],
        collection=col,
    )
    leg_l_geo = build_leg_mesh("Leg_L_Geo", +1, mats["legs_base"], col)
    leg_r_geo = build_leg_mesh("Leg_R_Geo", -1, mats["legs_base"], col)

    bind_object_to_bone(head_geo, arm_obj, "head")
    bind_object_to_bone(neck_geo, arm_obj, "torso")
    bind_object_to_bone(collar_geo, arm_obj, "torso")
    bind_object_to_bone(torso_geo, arm_obj, "torso")
    bind_object_to_bone(arm_l_geo, arm_obj, "arm_L")
    bind_object_to_bone(arm_r_geo, arm_obj, "arm_R")
    bind_object_to_bone(hand_l_geo, arm_obj, "hand_L")
    bind_object_to_bone(hand_r_geo, arm_obj, "hand_R")
    bind_object_to_bone(hips_geo, arm_obj, "hips")
    bind_object_to_bone(leg_l_geo, arm_obj, "leg_L")
    bind_object_to_bone(leg_r_geo, arm_obj, "leg_R")

    build_accessories(arm_obj, col, mats)
    create_all_animations(arm_obj)

    blend_path = BLENDER_DIR / "sources" / "character_base.blend"
    blend_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    glb_path = ROOT_DIR / "public" / "assets" / "models" / "character_base.glb"
    export_glb(glb_path, export_animations=True)
    print(f"Exported {glb_path} ({glb_path.stat().st_size} bytes)")
    return glb_path


if __name__ == "__main__":
    generate_character_asset()

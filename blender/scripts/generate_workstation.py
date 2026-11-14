"""Procedural Blender 5.3 generator for the Grossie HQ modular brick workstation.

Outputs:
  - blender/sources/workstation_modular.blend
  - public/assets/models/workstation_modular.glb

Coordinate alignment matches character_base.glb (Blender -Y = glTF +Z forward):
  - Origin (0, 0, 0) is the agent anchor point.
  - Chair sits at y = +0.18 (behind/under agent).
  - Desk sits at y = -0.78 (in front of agent), monitors face +Y toward agent.
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bmesh
import bpy
from mathutils import Euler, Matrix

SCRIPT_DIR = Path(__file__).resolve().parent
BLENDER_DIR = SCRIPT_DIR.parent
ROOT_DIR = BLENDER_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))

from common_bricks import (  # noqa: E402
    STUD_PITCH,
    add_bevel_to_bmesh,
    add_stud_to_bmesh,
    assign_material,
    create_abs_material,
    create_beveled_box,
    create_brick_object,
    create_cylinder_part,
    create_textured_abs_material,
    ensure_collection,
    export_glb,
    link_object,
    reset_scene,
    set_smooth_with_sharp_edges,
)
from generate_textures import generate_all_textures  # noqa: E402


def create_monitor_unit(
    prefix: str,
    center: tuple[float, float, float],
    yaw_deg: float,
    width: float,
    height: float,
    frame_mat: bpy.types.Material,
    screen_mat: bpy.types.Material,
    collection: bpy.types.Collection,
) -> tuple[bpy.types.Object, bpy.types.Object]:
    """Create a beveled monitor frame + UV-mapped front screen panel facing +Y."""
    cx, cy, cz = center
    rot = (0.0, 0.0, math.radians(yaw_deg))

    frame = create_beveled_box(
        f"{prefix}_Frame",
        size=(width + 0.08, 0.06, height + 0.08),
        location=(cx, cy, cz),
        bevel=0.012,
        material=frame_mat,
        collection=collection,
    )
    frame.rotation_euler = rot

    # Screen quad panel slightly proud of frame toward +Y (facing agent)
    bm = bmesh.new()
    hw = width * 0.5
    hh = height * 0.5
    v0 = bm.verts.new((-hw, 0.032, -hh))
    v1 = bm.verts.new((hw, 0.032, -hh))
    v2 = bm.verts.new((hw, 0.032, hh))
    v3 = bm.verts.new((-hw, 0.032, hh))
    face = bm.faces.new((v0, v1, v2, v3))
    uv_layer = bm.loops.layers.uv.new("UVMap")
    uvs = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
    for loop, uv in zip(face.loops, uvs):
        loop[uv_layer].uv = uv
    mesh = bpy.data.meshes.new(f"{prefix}_Screen")
    bm.to_mesh(mesh)
    bm.free()

    screen = bpy.data.objects.new(f"{prefix}_Screen", mesh)
    screen.location = (cx, cy, cz)
    screen.rotation_euler = rot
    link_object(screen, collection)
    assign_material(screen, screen_mat)
    return frame, screen


def create_keyboard_tile(
    location: tuple[float, float, float],
    material: bpy.types.Material,
    collection: bpy.types.Collection,
) -> bpy.types.Object:
    bm = bmesh.new()
    w, d, h = 0.62, 0.24, 0.035
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=(w, d, h), verts=bm.verts)
    add_bevel_to_bmesh(bm, offset=0.006, segments=2)

    uv_layer = bm.loops.layers.uv.new("UVMap")
    for face in bm.faces:
        is_top = face.normal.z > 0.7
        for loop in face.loops:
            if is_top:
                co = loop.vert.co
                u = (co.x / w) + 0.5
                v = (co.y / d) + 0.5
                loop[uv_layer].uv = (max(0.0, min(1.0, u)), max(0.0, min(1.0, v)))
            else:
                loop[uv_layer].uv = (0.04, 0.04)

    mesh = bpy.data.meshes.new("Keyboard_Tile_Geo")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new("Keyboard_Tile_Geo", mesh)
    obj.location = location
    obj.rotation_euler = (math.radians(-6.0), 0.0, 0.0)
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    assign_material(obj, material)
    return obj


def create_brick_mug(
    location: tuple[float, float, float],
    material: bpy.types.Material,
    collection: bpy.types.Collection,
) -> bpy.types.Object:
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        segments=20,
        radius1=0.085,
        radius2=0.085,
        depth=0.16,
        matrix=Matrix.Translation((0.0, 0.0, 0.08)),
    )
    # Handle block
    bmesh.ops.create_cube(
        bm,
        size=1.0,
        matrix=Matrix.Translation((0.105, 0.0, 0.08)) @ Matrix.Diagonal((0.06, 0.035, 0.10, 1.0)),
    )
    add_bevel_to_bmesh(bm, offset=0.008, segments=2)
    mesh = bpy.data.meshes.new("Mug_Geo")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new("Mug_Geo", mesh)
    obj.location = location
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    assign_material(obj, material)
    return obj


def generate_workstation_asset() -> Path:
    reset_scene()
    textures = generate_all_textures(BLENDER_DIR / "textures")
    col = ensure_collection("Grossie_Workstation")

    mats = {
        "desk_slate": create_abs_material("Mat_Desk_Slate", (0.14, 0.19, 0.28, 1.0), roughness=0.22),
        "desk_trim": create_abs_material("Mat_Desk_Trim", (0.24, 0.31, 0.45, 1.0), roughness=0.19),
        "desk_dark": create_abs_material("Mat_Desk_Dark", (0.07, 0.09, 0.14, 1.0), roughness=0.25),
        "chair_accent": create_abs_material("Mat_Chair_Accent", (0.20, 0.28, 0.42, 1.0), roughness=0.20),
        "chrome_metal": create_abs_material("Mat_Chrome", (0.68, 0.72, 0.78, 1.0), roughness=0.15, metallic=0.85),
        "keyboard": create_textured_abs_material("Mat_Keyboard_Tile", textures["keyboard_tile"], roughness=0.20),
        "mug_orange": create_abs_material("Mat_Mug_Orange", (0.94, 0.45, 0.16, 1.0), roughness=0.16),
        "screen_main": create_abs_material(
            "Mat_Monitor_Screen_Main",
            (0.06, 0.16, 0.28, 1.0),
            roughness=0.10,
            emission_color=(0.18, 0.65, 0.96, 1.0),
            emission_strength=1.2,
        ),
        "screen_sec": create_abs_material(
            "Mat_Monitor_Screen_Secondary",
            (0.06, 0.14, 0.24, 1.0),
            roughness=0.10,
            emission_color=(0.24, 0.56, 0.92, 1.0),
            emission_strength=0.9,
        ),
        "beacon_orb": create_abs_material(
            "Mat_Beacon_Orb",
            (0.28, 0.78, 0.96, 1.0),
            roughness=0.08,
            emission_color=(0.28, 0.78, 0.96, 1.0),
            emission_strength=1.5,
        ),
    }

    # --- 1. Modular Brick Desk (centered around y = -0.80, top at z = 0.88) ---
    # Tabletop (6x3 stud footprint: 2.40 x 1.20 m, thickness 0.12)
    bm_top = bmesh.new()
    bmesh.ops.create_cube(bm_top, size=1.0)
    bmesh.ops.scale(bm_top, vec=(2.40, 1.12, 0.12), verts=bm_top.verts)
    bmesh.ops.translate(bm_top, vec=(0.0, -0.80, 0.82), verts=bm_top.verts)
    add_bevel_to_bmesh(bm_top, offset=0.015, segments=2)
    # Corner 3D studs on back/sides of tabletop for genuine brick identity
    for sx in (-1.0, -0.6, 0.6, 1.0):
        add_stud_to_bmesh(bm_top, (sx, -1.20), 0.878)
    top_mesh = bpy.data.meshes.new("Desk_Top_Geo")
    bm_top.to_mesh(top_mesh)
    bm_top.free()
    desk_top = bpy.data.objects.new("Desk_Top_Geo", top_mesh)
    link_object(desk_top, col)
    set_smooth_with_sharp_edges(desk_top)
    assign_material(desk_top, mats["desk_slate"])

    # Left & Right support brick legs + base plates
    create_brick_object("Desk_BasePlate_L", 1, 3, height=0.10, location=(-1.02, -0.80, 0.0), with_studs=True, material=mats["desk_trim"], collection=col)
    create_beveled_box("Desk_Pillar_L", size=(0.30, 0.96, 0.68), location=(-1.02, -0.80, 0.43), material=mats["desk_dark"], collection=col)

    # Right drawer pedestal (built from stacked drawer bricks)
    create_brick_object("Desk_BasePlate_R", 2, 3, height=0.10, location=(0.86, -0.80, 0.0), with_studs=True, material=mats["desk_trim"], collection=col)
    create_beveled_box("Desk_Pedestal_R", size=(0.64, 0.98, 0.68), location=(0.86, -0.80, 0.43), material=mats["desk_trim"], collection=col)
    for dz in (0.28, 0.56):
        create_beveled_box(f"Desk_DrawerHandle_{int(dz*100)}", size=(0.24, 0.06, 0.05), location=(0.86, -0.29, dz), bevel=0.008, material=mats["chrome_metal"], collection=col)

    # Modesty back beam
    create_beveled_box("Desk_BackBeam", size=(1.60, 0.12, 0.30), location=(-0.10, -1.24, 0.61), material=mats["desk_dark"], collection=col)

    # --- 2. Dual Curved Monitors + Central Stand ---
    create_brick_object("Monitor_Stand_Base", 2, 1, height=0.10, location=(0.0, -1.12, 0.88), with_studs=False, material=mats["desk_dark"], collection=col)
    create_cylinder_part("Monitor_Stand_Pole", 0.055, 0.055, 0.42, location=(0.0, -1.14, 1.14), material=mats["chrome_metal"], collection=col)
    create_beveled_box("Monitor_Arm_Crossbar", size=(0.86, 0.06, 0.06), location=(0.0, -1.10, 1.32), bevel=0.008, material=mats["chrome_metal"], collection=col)

    create_monitor_unit(
        "Monitor_Main",
        center=(-0.22, -1.03, 1.35),
        yaw_deg=-10.0,
        width=0.76,
        height=0.46,
        frame_mat=mats["desk_dark"],
        screen_mat=mats["screen_main"],
        collection=col,
    )
    create_monitor_unit(
        "Monitor_Secondary",
        center=(0.56, -0.96, 1.33),
        yaw_deg=24.0,
        width=0.56,
        height=0.42,
        frame_mat=mats["desk_dark"],
        screen_mat=mats["screen_sec"],
        collection=col,
    )

    # --- 3. Keyboard, Mug & Status Beacon ---
    create_keyboard_tile((0.0, -0.49, 0.895), mats["keyboard"], col)
    create_brick_mug((0.76, -0.54, 0.88), mats["mug_orange"], col)

    create_brick_object("Status_Beacon_Base", 1, 1, height=0.12, location=(-0.94, -1.06, 0.88), with_studs=False, material=mats["desk_dark"], collection=col)
    create_cylinder_part("Status_Beacon_Pole", 0.045, 0.045, 0.34, location=(-0.94, -1.06, 1.15), material=mats["chrome_metal"], collection=col)
    create_cylinder_part("Status_Beacon_Orb", 0.11, 0.11, 0.18, segments=20, bevel=0.03, location=(-0.94, -1.06, 1.40), material=mats["beacon_orb"], collection=col)

    # --- 4. Modular Brick Swivel Chair (centered at x=0, y=+0.22) ---
    chair_y = 0.22
    create_cylinder_part("Chair_Center_Hub", 0.08, 0.09, 0.34, location=(0.0, chair_y, 0.24), material=mats["chrome_metal"], collection=col)
    for i in range(5):
        ang = math.radians(i * 72.0)
        lx = math.sin(ang) * 0.22
        ly = chair_y + math.cos(ang) * 0.22
        spoke = create_beveled_box(
            f"Chair_LegSpoke_{i}",
            size=(0.08, 0.36, 0.06),
            location=(lx, ly, 0.07),
            bevel=0.008,
            material=mats["desk_dark"],
            collection=col,
        )
        spoke.rotation_euler = (0.0, 0.0, -ang)
        create_cylinder_part(f"Chair_Caster_{i}", 0.04, 0.04, 0.05, location=(math.sin(ang) * 0.36, chair_y + math.cos(ang) * 0.36, 0.03), material=mats["desk_dark"], collection=col)

    # Seat cushion with 2 rear studs
    bm_seat = bmesh.new()
    bmesh.ops.create_cube(bm_seat, size=1.0)
    bmesh.ops.scale(bm_seat, vec=(0.74, 0.64, 0.12), verts=bm_seat.verts)
    bmesh.ops.translate(bm_seat, vec=(0.0, chair_y, 0.44), verts=bm_seat.verts)
    add_bevel_to_bmesh(bm_seat, offset=0.018, segments=2)
    seat_mesh = bpy.data.meshes.new("Chair_Seat_Geo")
    bm_seat.to_mesh(seat_mesh)
    bm_seat.free()
    seat_obj = bpy.data.objects.new("Chair_Seat_Geo", seat_mesh)
    link_object(seat_obj, col)
    set_smooth_with_sharp_edges(seat_obj)
    assign_material(seat_obj, mats["chair_accent"])

    # Backrest spine + cushioned back panel
    create_beveled_box("Chair_Spine_Geo", size=(0.16, 0.08, 0.56), location=(0.0, chair_y + 0.32, 0.72), bevel=0.012, material=mats["desk_dark"], collection=col)
    create_brick_object("Chair_Back_Geo", 2, 1, height=0.52, location=(0.0, chair_y + 0.26, 0.62), with_studs=True, material=mats["chair_accent"], collection=col)
    for sx in (-0.38, 0.38):
        create_beveled_box(f"Chair_Armrest_{'L' if sx > 0 else 'R'}", size=(0.09, 0.40, 0.06), location=(sx, chair_y + 0.04, 0.68), bevel=0.01, material=mats["desk_dark"], collection=col)
        create_beveled_box(f"Chair_ArmPost_{'L' if sx > 0 else 'R'}", size=(0.06, 0.06, 0.22), location=(sx, chair_y + 0.14, 0.56), bevel=0.008, material=mats["chrome_metal"], collection=col)

    blend_path = BLENDER_DIR / "sources" / "workstation_modular.blend"
    blend_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    glb_path = ROOT_DIR / "public" / "assets" / "models" / "workstation_modular.glb"
    export_glb(glb_path, export_animations=False)
    print(f"Exported {glb_path} ({glb_path.stat().st_size} bytes)")
    return glb_path


if __name__ == "__main__":
    generate_workstation_asset()

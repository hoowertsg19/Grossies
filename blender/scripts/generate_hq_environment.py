"""Procedural Blender 5.3 generator for the full 7-zone Grossie HQ 3D environment.

Produces:
  - blender/sources/grossie_hq_env.blend
  - public/assets/models/grossie_hq_env.glb

Coordinates use Blender (+X right, +Y back, +Z up) aligned so that glTF
Y-up export maps `(xb, yb, zb)` -> Three.js `(xb, zb, -yb)`, matching `HQ_ZONES`
and `CHARACTER_CONFIGS` in `src/contracts/ui-contracts.ts` without colliding with
workstations or walking paths.
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix

SCRIPT_DIR = Path(__file__).resolve().parent
BLENDER_DIR = SCRIPT_DIR.parent
ROOT_DIR = BLENDER_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))

from common_bricks import (  # noqa: E402
    STUD_PITCH,
    STUD_RADIUS,
    STUD_HEIGHT,
    add_bevel_to_bmesh,
    add_stud_to_bmesh,
    assign_material,
    create_abs_material,
    ensure_collection,
    export_glb,
    link_object,
    reset_scene,
    set_smooth_with_sharp_edges,
)


def _to_blender(three_x: float, three_y: float, three_z: float) -> tuple[float, float, float]:
    """Convert Three.js Y-up coords to Blender Z-up coords before glTF Y-up export."""
    return (three_x, -three_z, three_y)


def _append_box(
    bm: bmesh.types.BMesh,
    center: tuple[float, float, float],
    size: tuple[float, float, float],
    rot_z: float = 0.0,
) -> None:
    rot_mat = Matrix.Rotation(rot_z, 4, "Z")
    scale_mat = Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    trans_mat = Matrix.Translation(center)
    bmesh.ops.create_cube(bm, size=1.0, matrix=trans_mat @ rot_mat @ scale_mat)


def _append_stud_strip(
    bm: bmesh.types.BMesh,
    start_xy: tuple[float, float],
    count_x: int,
    count_y: int,
    top_z: float,
    step: float = STUD_PITCH,
) -> None:
    for ix in range(count_x):
        for iy in range(count_y):
            add_stud_to_bmesh(
                bm,
                (start_xy[0] + ix * step, start_xy[1] + iy * step),
                top_z - 0.002,
                radius=STUD_RADIUS,
                height=STUD_HEIGHT,
                segments=14,
            )


def _finalize_bmesh_object(
    name: str,
    bm: bmesh.types.BMesh,
    material: bpy.types.Material,
    collection: bpy.types.Collection,
    bevel: float = 0.0,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> bpy.types.Object:
    if bevel > 0.0:
        add_bevel_to_bmesh(bm, offset=bevel, segments=2)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    assign_material(obj, material)
    return obj


def _build_zone_command_center(
    mats: dict[str, bpy.types.Material],
    col: bpy.types.Collection,
) -> None:
    # Three.js deck center [0, 0.16, -4.4] -> Blender (0, 4.4, 0.16)
    bm_zone = bmesh.new()
    # Rear parapet wall on raised platform
    _append_box(bm_zone, _to_blender(0.0, 0.42, -5.78), (5.4, 0.28, 0.52))
    # Left & right front entrance steps onto raised deck
    for sx in (-1.9, 1.9):
        _append_box(bm_zone, _to_blender(sx, 0.04, -2.85), (1.1, 0.36, 0.08))
        _append_box(bm_zone, _to_blender(sx, 0.10, -3.12), (1.1, 0.32, 0.08))
    # Corner accent pylons
    for px in (-2.85, 2.85):
        _append_box(bm_zone, _to_blender(px, 0.45, -3.28), (0.36, 0.36, 0.58))
    add_bevel_to_bmesh(bm_zone, offset=0.012, segments=2)
    _append_stud_strip(bm_zone, (-2.4, 5.78), 13, 1, 0.68)
    for px in (-2.85, 2.85):
        add_stud_to_bmesh(bm_zone, (px, 3.28), 0.74, segments=14)
    _finalize_bmesh_object("Zone_CommandCenter", bm_zone, mats["indigo"], col)

    # Holographic Strategy Table (right side of Command Deck, clear of Astra desk)
    bm_holo = bmesh.new()
    bx, by, bz = _to_blender(2.25, 0.16, -4.45)
    bmesh.ops.create_cone(
        bm_holo,
        cap_ends=True,
        segments=8,
        radius1=0.42,
        radius2=0.46,
        depth=0.58,
        matrix=Matrix.Translation((bx, by, bz + 0.29)),
    )
    bmesh.ops.create_cone(
        bm_holo,
        cap_ends=True,
        segments=16,
        radius1=0.30,
        radius2=0.14,
        depth=0.34,
        matrix=Matrix.Translation((bx, by, bz + 0.80)),
    )
    _finalize_bmesh_object("Command_HoloTable_Geo", bm_holo, mats["holo_cyan"], col, bevel=0.008)


def _build_zone_architecture_studio(
    mats: dict[str, bpy.types.Material],
    col: bpy.types.Collection,
) -> None:
    bm_zone = bmesh.new()
    # Low warm-amber modular zone perimeter frame around Architecture Studio [-5.4, 0, 0.2]
    _append_box(bm_zone, _to_blender(-5.4, 0.04, -2.05), (4.0, 0.22, 0.08))
    _append_box(bm_zone, _to_blender(-5.4, 0.04, 2.25), (4.0, 0.22, 0.08))
    _append_box(bm_zone, _to_blender(-7.3, 0.04, 0.10), (0.24, 4.10, 0.08))
    add_bevel_to_bmesh(bm_zone, offset=0.010, segments=2)
    _append_stud_strip(bm_zone, (-7.0, 2.05), 9, 1, 0.08)
    _finalize_bmesh_object("Zone_ArchitectureStudio", bm_zone, mats["amber"], col)

    # Blueprint Drafting Easel + Reference Stack at [-6.95, 0, -1.55]
    bm_board = bmesh.new()
    bx, by, bz = _to_blender(-6.95, 0.0, -1.55)
    _append_box(bm_board, (bx, by, bz + 0.35), (0.48, 0.90, 0.70))
    _append_box(bm_board, (bx + 0.08, by, bz + 1.12), (0.14, 1.24, 0.84), rot_z=math.radians(15))
    add_bevel_to_bmesh(bm_board, offset=0.010, segments=2)
    add_stud_to_bmesh(bm_board, (bx - 0.12, by - 0.30), bz + 0.70, segments=14)
    add_stud_to_bmesh(bm_board, (bx - 0.12, by + 0.30), bz + 0.70, segments=14)
    _finalize_bmesh_object("Arch_BlueprintBoard_Geo", bm_board, mats["glass_cyan"], col)


def _build_zone_development_lab(
    mats: dict[str, bpy.types.Material],
    col: bpy.types.Collection,
) -> None:
    bm_zone = bmesh.new()
    # Emerald brick frame around Development Lab [+5.4, 0, 0.2]
    _append_box(bm_zone, _to_blender(5.4, 0.04, -2.05), (4.0, 0.22, 0.08))
    _append_box(bm_zone, _to_blender(5.4, 0.04, 2.25), (4.0, 0.22, 0.08))
    _append_box(bm_zone, _to_blender(7.3, 0.04, 0.10), (0.24, 4.10, 0.08))
    add_bevel_to_bmesh(bm_zone, offset=0.010, segments=2)
    _append_stud_strip(bm_zone, (3.8, 2.05), 9, 1, 0.08)
    _finalize_bmesh_object("Zone_DevelopmentLab", bm_zone, mats["emerald"], col)

    # Server Rack Tower at [6.95, 0, -1.55]
    bm_rack = bmesh.new()
    bx, by, bz = _to_blender(6.95, 0.0, -1.55)
    _append_box(bm_rack, (bx, by, bz + 0.88), (0.58, 0.92, 1.76))
    for level_z in (0.35, 0.70, 1.05, 1.40):
        _append_box(bm_rack, (bx - 0.26, by, bz + level_z), (0.10, 0.74, 0.14))
    add_bevel_to_bmesh(bm_rack, offset=0.010, segments=2)
    _append_stud_strip(bm_rack, (bx - 0.20, by - 0.30), 2, 3, bz + 1.76, step=0.30)
    _finalize_bmesh_object("DevLab_ServerRack_Geo", bm_rack, mats["slate_dark"], col)


def _build_zone_memory_archive(
    mats: dict[str, bpy.types.Material],
    col: bpy.types.Collection,
) -> None:
    bm_zone = bmesh.new()
    _append_box(bm_zone, _to_blender(-5.2, 0.04, 2.75), (3.8, 0.22, 0.08))
    _append_box(bm_zone, _to_blender(-5.2, 0.04, 6.75), (3.8, 0.22, 0.08))
    _append_box(bm_zone, _to_blender(-7.15, 0.04, 4.75), (0.24, 3.80, 0.08))
    # Pedestal for glowing memory crystal
    _append_box(bm_zone, _to_blender(-6.85, 0.32, 4.80), (0.56, 0.64, 0.64))
    _finalize_bmesh_object("Zone_MemoryArchive", bm_zone, mats["sky"], col, bevel=0.010)

    for suffix, z_pos in (("L", 3.60), ("R", 6.00)):
        bm_rack = bmesh.new()
        bx, by, bz = _to_blender(-6.88, 0.0, z_pos)
        _append_box(bm_rack, (bx, by, bz + 0.78), (0.52, 0.78, 1.56))
        for shelf in (0.32, 0.72, 1.12):
            _append_box(bm_rack, (bx + 0.22, by, bz + shelf), (0.12, 0.62, 0.16))
        add_bevel_to_bmesh(bm_rack, offset=0.010, segments=2)
        add_stud_to_bmesh(bm_rack, (bx, by - 0.20), bz + 1.56, segments=14)
        add_stud_to_bmesh(bm_rack, (bx, by + 0.20), bz + 1.56, segments=14)
        _finalize_bmesh_object(f"Memory_VaultRack_{suffix}", bm_rack, mats["slate_mid"], col)

    # Crystal core floating inside cradle at [-6.85, 0.92, 4.80]
    bm_crys = bmesh.new()
    cx, cy, cz = _to_blender(-6.85, 0.95, 4.80)
    bmesh.ops.create_icosphere(bm_crys, subdivisions=1, radius=0.26, matrix=Matrix.Translation((cx, cy, cz)))
    _finalize_bmesh_object("Memory_Crystal_Core", bm_crys, mats["holo_cyan"], col)


def _build_zone_qa_security(
    mats: dict[str, bpy.types.Material],
    col: bpy.types.Collection,
) -> None:
    bm_zone = bmesh.new()
    _append_box(bm_zone, _to_blender(5.2, 0.04, 2.75), (3.8, 0.22, 0.08))
    _append_box(bm_zone, _to_blender(5.2, 0.04, 6.75), (3.8, 0.22, 0.08))
    _append_box(bm_zone, _to_blender(7.15, 0.04, 4.75), (0.24, 3.80, 0.08))
    _finalize_bmesh_object("Zone_QASecurity", bm_zone, mats["rose"], col, bevel=0.010)

    # Security Scanner Arch Gate at [6.88, 0, 4.80]
    bm_gate = bmesh.new()
    gx, gy, gz = _to_blender(6.88, 0.0, 4.80)
    _append_box(bm_gate, (gx, gy - 0.65, gz + 0.85), (0.34, 0.34, 1.70))
    _append_box(bm_gate, (gx, gy + 0.65, gz + 0.85), (0.34, 0.34, 1.70))
    _append_box(bm_gate, (gx, gy, gz + 1.78), (0.38, 1.72, 0.26))
    add_bevel_to_bmesh(bm_gate, offset=0.010, segments=2)
    add_stud_to_bmesh(bm_gate, (gx, gy - 0.55), gz + 1.91, segments=14)
    add_stud_to_bmesh(bm_gate, (gx, gy), gz + 1.91, segments=14)
    add_stud_to_bmesh(bm_gate, (gx, gy + 0.55), gz + 1.91, segments=14)
    _finalize_bmesh_object("QA_SecurityGate_Geo", bm_gate, mats["slate_dark"], col)


def _build_zone_provider_hub(
    mats: dict[str, bpy.types.Material],
    col: bpy.types.Collection,
) -> None:
    bm_zone = bmesh.new()
    # Stepped docking apron along front zone [0, 0, 6.2]
    _append_box(bm_zone, _to_blender(0.0, 0.05, 6.35), (5.2, 1.15, 0.10))
    add_bevel_to_bmesh(bm_zone, offset=0.010, segments=2)
    _append_stud_strip(bm_zone, (-2.4, -5.85), 13, 1, 0.10)
    _finalize_bmesh_object("Zone_ProviderHub", bm_zone, mats["gold"], col)

    provider_specs = [
        ("codex", -1.95),
        ("opencode", -0.65),
        ("claude", 0.65),
        ("gemini", 1.95),
    ]
    for pid, tx in provider_specs:
        # Modular Docking Bay plinth + blade
        bm_bay = bmesh.new()
        bx, by, bz = _to_blender(tx, 0.10, 6.35)
        _append_box(bm_bay, (bx, by, bz + 0.26), (0.76, 0.68, 0.52))
        _append_box(bm_bay, (bx, by - 0.12, bz + 0.60), (0.58, 0.26, 0.20))
        add_bevel_to_bmesh(bm_bay, offset=0.010, segments=2)
        add_stud_to_bmesh(bm_bay, (bx - 0.20, by + 0.18), bz + 0.52, segments=14)
        add_stud_to_bmesh(bm_bay, (bx + 0.20, by + 0.18), bz + 0.52, segments=14)
        _finalize_bmesh_object(f"Provider_Bay_{pid}", bm_bay, mats["slate_dark"], col)

        # Dedicated glowing beacon mesh + unique material per provider for live telemetry tinting
        beacon_mat = create_abs_material(
            f"Mat_Provider_Beacon_{pid}",
            (0.22, 0.78, 0.58, 1.0),
            roughness=0.10,
            emission_color=(0.22, 0.78, 0.58, 1.0),
            emission_strength=1.4,
        )
        bm_beacon = bmesh.new()
        bmesh.ops.create_cone(
            bm_beacon,
            cap_ends=True,
            segments=14,
            radius1=0.14,
            radius2=0.11,
            depth=0.22,
            matrix=Matrix.Translation((bx, by - 0.12, bz + 0.81)),
        )
        _finalize_bmesh_object(f"Provider_Beacon_{pid}", bm_beacon, beacon_mat, col)


def _build_zone_meeting_table(
    mats: dict[str, bpy.types.Material],
    col: bpy.types.Collection,
) -> None:
    # Placed east of Argon's desk (Argon spans X [-2.7..-0.7]) around Three [1.45, 0, 1.25]
    cx, cz = 1.45, 1.25

    bm_zone = bmesh.new()
    tx, ty, tz = _to_blender(cx, 0.02, cz)
    bmesh.ops.create_cone(
        bm_zone,
        cap_ends=True,
        segments=8,
        radius1=1.55,
        radius2=1.55,
        depth=0.04,
        matrix=Matrix.Translation((tx, ty, tz)),
    )
    _finalize_bmesh_object("Zone_MeetingTable", bm_zone, mats["teal"], col)

    # Octagonal Brick Conference Table
    bm_table = bmesh.new()
    bmesh.ops.create_cone(
        bm_table,
        cap_ends=True,
        segments=8,
        radius1=0.28,
        radius2=0.34,
        depth=0.58,
        matrix=Matrix.Translation((tx, ty, 0.31)),
    )
    bmesh.ops.create_cone(
        bm_table,
        cap_ends=True,
        segments=8,
        radius1=0.86,
        radius2=0.86,
        depth=0.11,
        matrix=Matrix.Translation((tx, ty, 0.65)),
    )
    add_bevel_to_bmesh(bm_table, offset=0.010, segments=2)
    for i in range(8):
        ang = i * (math.pi / 4.0)
        add_stud_to_bmesh(bm_table, (tx + math.cos(ang) * 0.66, ty + math.sin(ang) * 0.66), 0.703, segments=14)
    _finalize_bmesh_object("Meeting_Table_Geo", bm_table, mats["slate_mid"], col)

    # Central Handoff Holoprojector Dome
    bm_holo = bmesh.new()
    bmesh.ops.create_cone(
        bm_holo,
        cap_ends=True,
        segments=16,
        radius1=0.26,
        radius2=0.06,
        depth=0.28,
        matrix=Matrix.Translation((tx, ty, 0.85)),
    )
    _finalize_bmesh_object("Meeting_HoloProjector_Geo", bm_holo, mats["holo_cyan"], col)

    # 6 Modular Brick Conference Chairs
    for i in range(6):
        ang = math.radians(i * 60.0 + 15.0)
        sx = cx + math.cos(ang) * 1.18
        sz = cz + math.sin(ang) * 1.18
        px, py, pz = _to_blender(sx, 0.0, sz)
        bm_chair = bmesh.new()
        _append_box(bm_chair, (px, py, pz + 0.19), (0.14, 0.14, 0.34))
        _append_box(bm_chair, (px, py, pz + 0.39), (0.42, 0.42, 0.09), rot_z=-ang)
        bx_back = px + math.cos(ang) * 0.17
        by_back = py - math.sin(ang) * 0.17
        _append_box(bm_chair, (bx_back, by_back, pz + 0.60), (0.10, 0.38, 0.34), rot_z=-ang)
        _finalize_bmesh_object(f"Meeting_Chair_{i + 1}", bm_chair, mats["teal"], col, bevel=0.010)


def _build_perimeter_and_glass(
    mats: dict[str, bpy.types.Material],
    col: bpy.types.Collection,
) -> None:
    bm_walls = bmesh.new()
    # Low rear brick boundary credenza (keeps camera sightlines open)
    _append_box(bm_walls, _to_blender(-5.4, 0.34, -6.25), (3.8, 0.28, 0.68))
    _append_box(bm_walls, _to_blender(5.4, 0.34, -6.25), (3.8, 0.28, 0.68))
    # Rear center Command backdrop columns
    _append_box(bm_walls, _to_blender(-3.2, 0.82, -6.25), (0.44, 0.44, 1.64))
    _append_box(bm_walls, _to_blender(3.2, 0.82, -6.25), (0.44, 0.44, 1.64))
    _append_box(bm_walls, _to_blender(0.0, 1.54, -6.25), (6.80, 0.32, 0.24))
    # Wing divider dwarf brick sills between upper & lower rooms
    _append_box(bm_walls, _to_blender(-5.6, 0.16, 2.50), (3.2, 0.20, 0.32))
    _append_box(bm_walls, _to_blender(5.6, 0.16, 2.50), (3.2, 0.20, 0.32))
    add_bevel_to_bmesh(bm_walls, offset=0.012, segments=2)
    _append_stud_strip(bm_walls, (-3.2, 6.25), 17, 1, 1.66)
    _finalize_bmesh_object("HQ_Perimeter_Walls", bm_walls, mats["slate_dark"], col)

    # Translucent Glass Partition Brick Panels
    bm_glass = bmesh.new()
    _append_box(bm_glass, _to_blender(-3.35, 0.62, -3.55), (0.10, 1.90, 0.88))
    _append_box(bm_glass, _to_blender(3.35, 0.62, -3.55), (0.10, 1.90, 0.88))
    _append_box(bm_glass, _to_blender(-5.6, 0.56, 2.50), (2.8, 0.08, 0.52))
    _append_box(bm_glass, _to_blender(5.6, 0.56, 2.50), (2.8, 0.08, 0.52))
    _finalize_bmesh_object("HQ_Glass_Partitions", bm_glass, mats["glass_cyan"], col, bevel=0.006)


def generate_hq_environment_asset() -> Path:
    reset_scene()
    col = ensure_collection("Grossie_HQ_Environment")

    mats = {
        "slate_dark": create_abs_material("Mat_Env_SlateDark", (0.09, 0.13, 0.20, 1.0), roughness=0.22),
        "slate_mid": create_abs_material("Mat_Env_SlateMid", (0.16, 0.22, 0.32, 1.0), roughness=0.20),
        "indigo": create_abs_material("Mat_Env_Indigo", (0.36, 0.32, 0.78, 1.0), roughness=0.18),
        "amber": create_abs_material("Mat_Env_Amber", (0.88, 0.49, 0.18, 1.0), roughness=0.18),
        "emerald": create_abs_material("Mat_Env_Emerald", (0.19, 0.68, 0.49, 1.0), roughness=0.18),
        "sky": create_abs_material("Mat_Env_Sky", (0.22, 0.56, 0.88, 1.0), roughness=0.18),
        "rose": create_abs_material("Mat_Env_Rose", (0.78, 0.28, 0.44, 1.0), roughness=0.18),
        "gold": create_abs_material("Mat_Env_Gold", (0.90, 0.72, 0.24, 1.0), roughness=0.18),
        "teal": create_abs_material("Mat_Env_Teal", (0.18, 0.66, 0.70, 1.0), roughness=0.18),
        "glass_cyan": create_abs_material(
            "Mat_Env_GlassCyan",
            (0.32, 0.76, 0.96, 1.0),
            roughness=0.08,
            alpha=0.45,
            emission_color=(0.18, 0.62, 0.92, 1.0),
            emission_strength=0.35,
        ),
        "holo_cyan": create_abs_material(
            "Mat_Env_HoloCyan",
            (0.28, 0.85, 0.98, 1.0),
            roughness=0.08,
            alpha=0.72,
            emission_color=(0.24, 0.82, 0.98, 1.0),
            emission_strength=1.5,
        ),
    }

    _build_zone_command_center(mats, col)
    _build_zone_architecture_studio(mats, col)
    _build_zone_development_lab(mats, col)
    _build_zone_memory_archive(mats, col)
    _build_zone_qa_security(mats, col)
    _build_zone_provider_hub(mats, col)
    _build_zone_meeting_table(mats, col)
    _build_perimeter_and_glass(mats, col)

    blend_path = BLENDER_DIR / "sources" / "grossie_hq_env.blend"
    blend_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))

    glb_path = ROOT_DIR / "public" / "assets" / "models" / "grossie_hq_env.glb"
    export_glb(glb_path, export_animations=False)
    print(f"Exported {glb_path} ({glb_path.stat().st_size} bytes)")
    return glb_path


if __name__ == "__main__":
    generate_hq_environment_asset()

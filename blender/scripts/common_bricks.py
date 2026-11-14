"""Reusable Blender 5.3 procedural ABS construction-brick geometry & PBR helpers.

Designed for Blender 5.3+ headless execution (`blender -b -P ...`).
Avoids locale-sensitive node lookups by querying node types (`BSDF_PRINCIPLED`).
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Iterable, Sequence

import bmesh
import bpy
from mathutils import Matrix, Vector


# Standardized brick unit scale (1 stud pitch = 0.40 m in world scene for comfortable visibility)
STUD_PITCH = 0.40
BRICK_HEIGHT = 0.48
PLATE_HEIGHT = 0.16
STUD_RADIUS = 0.125
STUD_HEIGHT = 0.085
BEVEL_SMALL = 0.014


def reset_scene() -> None:
    """Clear all objects, meshes, materials, actions, and images cleanly."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0
    scene.render.fps = 24


def ensure_collection(name: str, parent: bpy.types.Collection | None = None) -> bpy.types.Collection:
    if name in bpy.data.collections:
        return bpy.data.collections[name]
    col = bpy.data.collections.new(name)
    target_parent = parent or bpy.context.scene.collection
    target_parent.children.link(col)
    return col


def link_object(obj: bpy.types.Object, collection: bpy.types.Collection | None = None) -> bpy.types.Object:
    col = collection or bpy.context.scene.collection
    if obj.name not in col.objects:
        col.objects.link(obj)
    return obj


def set_smooth_with_sharp_edges(obj: bpy.types.Object) -> None:
    """Apply smooth shading while preserving sharp edge contrast where appropriate."""
    if obj.type != "MESH":
        return
    mesh = obj.data
    for poly in mesh.polygons:
        poly.use_smooth = True


def _find_principled_bsdf(mat: bpy.types.Material) -> bpy.types.Node:
    nt = mat.node_tree
    if nt is None:
        mat.use_nodes = True
        nt = mat.node_tree
    for node in nt.nodes:
        if node.type == "BSDF_PRINCIPLED":
            return node
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    out = next((n for n in nt.nodes if n.type == "OUTPUT_MATERIAL"), None)
    if out is None:
        out = nt.nodes.new("ShaderNodeOutputMaterial")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return bsdf


def _set_socket(node: bpy.types.Node, names: Sequence[str], value: object) -> None:
    for name in names:
        sock = node.inputs.get(name)
        if sock is not None:
            sock.default_value = value
            return


def create_abs_material(
    name: str,
    base_color: tuple[float, float, float, float],
    roughness: float = 0.18,
    metallic: float = 0.0,
    coat_weight: float = 0.35,
    coat_roughness: float = 0.08,
    emission_color: tuple[float, float, float, float] | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
) -> bpy.types.Material:
    """Create a realistic stylized ABS plastic PBR material compatible with glTF 2.0."""
    if name in bpy.data.materials:
        mat = bpy.data.materials[name]
    else:
        mat = bpy.data.materials.new(name=name)
    bsdf = _find_principled_bsdf(mat)
    _set_socket(bsdf, ("Base Color",), base_color)
    _set_socket(bsdf, ("Metallic",), metallic)
    _set_socket(bsdf, ("Roughness",), roughness)
    _set_socket(bsdf, ("IOR",), 1.49)
    _set_socket(bsdf, ("Coat Weight",), coat_weight)
    _set_socket(bsdf, ("Coat Roughness",), coat_roughness)
    _set_socket(bsdf, ("Alpha",), alpha)
    if emission_color is not None and emission_strength > 0.0:
        _set_socket(bsdf, ("Emission Color",), emission_color)
        _set_socket(bsdf, ("Emission Strength",), emission_strength)
    if alpha < 0.99:
        mat.blend_method = "BLEND" if hasattr(mat, "blend_method") else "OPAQUE"
    return mat


def create_textured_abs_material(
    name: str,
    image_path: Path,
    roughness: float = 0.16,
    coat_weight: float = 0.35,
) -> bpy.types.Material:
    """Create an ABS material wired to an image texture (printed face or tile)."""
    mat = create_abs_material(
        name=name,
        base_color=(1.0, 1.0, 1.0, 1.0),
        roughness=roughness,
        coat_weight=coat_weight,
    )
    nt = mat.node_tree
    bsdf = _find_principled_bsdf(mat)
    tex_node = nt.nodes.new("ShaderNodeTexImage")
    img = bpy.data.images.load(str(image_path), check_existing=True)
    img.colorspace_settings.name = "sRGB"
    tex_node.image = img
    nt.links.new(tex_node.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


def assign_material(obj: bpy.types.Object, mat: bpy.types.Material) -> None:
    if obj.type != "MESH":
        return
    if len(obj.data.materials) == 0:
        obj.data.materials.append(mat)
    else:
        obj.data.materials[0] = mat


def add_bevel_to_bmesh(bm: bmesh.types.BMesh, offset: float = BEVEL_SMALL, segments: int = 2) -> None:
    edges = [e for e in bm.edges]
    if not edges:
        return
    bmesh.ops.bevel(
        bm,
        geom=edges,
        offset=offset,
        offset_type="OFFSET",
        segments=segments,
        profile=0.5,
        affect="EDGES",
        clamp_overlap=True,
    )


def add_stud_to_bmesh(
    bm: bmesh.types.BMesh,
    center_xy: tuple[float, float],
    base_z: float,
    radius: float = STUD_RADIUS,
    height: float = STUD_HEIGHT,
    segments: int = 16,
) -> None:
    """Append a beveled cylindrical 3D stud directly into an existing BMesh."""
    cx, cy = center_xy
    mat_t = Matrix.Translation((cx, cy, base_z + height * 0.5))
    ret = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius * 0.94,
        depth=height,
        matrix=mat_t,
    )
    verts = ret["verts"]
    top_edges = [
        e
        for e in bm.edges
        if e.verts[0] in verts
        and e.verts[1] in verts
        and e.verts[0].co.z > base_z + height * 0.75
        and e.verts[1].co.z > base_z + height * 0.75
    ]
    if top_edges:
        bmesh.ops.bevel(
            bm,
            geom=top_edges,
            offset=radius * 0.14,
            offset_type="OFFSET",
            segments=2,
            profile=0.5,
            affect="EDGES",
            clamp_overlap=True,
        )


def create_brick_object(
    name: str,
    studs_x: int,
    studs_y: int,
    height: float = BRICK_HEIGHT,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    with_studs: bool = True,
    bevel: float = BEVEL_SMALL,
    material: bpy.types.Material | None = None,
    collection: bpy.types.Collection | None = None,
) -> bpy.types.Object:
    """Build a beveled construction brick with 3D cylindrical studs on top.

    Origin sits at the bottom center of the brick (Z = 0..height).
    """
    bm = bmesh.new()
    gap = 0.006
    sx = studs_x * STUD_PITCH - gap
    sy = studs_y * STUD_PITCH - gap
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=(sx, sy, height), verts=bm.verts)
    bmesh.ops.translate(bm, vec=(0.0, 0.0, height * 0.5), verts=bm.verts)
    if bevel > 0.0:
        add_bevel_to_bmesh(bm, offset=bevel, segments=2)

    if with_studs:
        start_x = -((studs_x - 1) * STUD_PITCH) * 0.5
        start_y = -((studs_y - 1) * STUD_PITCH) * 0.5
        for ix in range(studs_x):
            for iy in range(studs_y):
                add_stud_to_bmesh(
                    bm,
                    (start_x + ix * STUD_PITCH, start_y + iy * STUD_PITCH),
                    height - 0.003,
                )

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()

    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    if material is not None:
        assign_material(obj, material)
    return obj


def create_beveled_box(
    name: str,
    size: tuple[float, float, float],
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    bevel: float = BEVEL_SMALL,
    segments: int = 2,
    material: bpy.types.Material | None = None,
    collection: bpy.types.Collection | None = None,
) -> bpy.types.Object:
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=size, verts=bm.verts)
    if bevel > 0.0:
        add_bevel_to_bmesh(bm, offset=bevel, segments=segments)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    if material is not None:
        assign_material(obj, material)
    return obj


def create_cylinder_part(
    name: str,
    radius1: float,
    radius2: float,
    depth: float,
    segments: int = 24,
    bevel: float = 0.01,
    location: tuple[float, float, float] = (0.0, 0.0, 0.0),
    rotation: tuple[float, float, float] = (0.0, 0.0, 0.0),
    material: bpy.types.Material | None = None,
    collection: bpy.types.Collection | None = None,
) -> bpy.types.Object:
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius1,
        radius2=radius2,
        depth=depth,
    )
    if bevel > 0.0:
        cap_edges = [
            e
            for e in bm.edges
            if abs(e.verts[0].co.z - e.verts[1].co.z) < 1e-4
            and abs(abs(e.verts[0].co.z) - depth * 0.5) < 1e-3
        ]
        if cap_edges:
            bmesh.ops.bevel(
                bm,
                geom=cap_edges,
                offset=bevel,
                offset_type="OFFSET",
                segments=2,
                profile=0.5,
                affect="EDGES",
                clamp_overlap=True,
            )
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = location
    obj.rotation_euler = rotation
    link_object(obj, collection)
    set_smooth_with_sharp_edges(obj)
    if material is not None:
        assign_material(obj, material)
    return obj


def bind_object_to_bone(
    obj: bpy.types.Object,
    armature_obj: bpy.types.Object,
    bone_name: str,
) -> None:
    """Parent a mesh object to an armature and weight all vertices 1.0 to bone_name."""
    obj.parent = armature_obj
    vg = obj.vertex_groups.get(bone_name) or obj.vertex_groups.new(name=bone_name)
    verts = [v.index for v in obj.data.vertices]
    if verts:
        vg.add(verts, 1.0, "REPLACE")
    mod = obj.modifiers.new(name="Armature", type="ARMATURE")
    mod.object = armature_obj
    mod.use_vertex_groups = True


def export_glb(filepath: Path, export_animations: bool = False) -> None:
    filepath.parent.mkdir(parents=True, exist_ok=True)
    kwargs: dict[str, object] = {
        "filepath": str(filepath),
        "export_format": "GLB",
        "export_yup": True,
        "export_apply": False,
        "export_materials": "EXPORT",
        "export_texcoords": True,
        "export_normals": True,
        "export_animations": export_animations,
    }
    if export_animations:
        kwargs["export_animation_mode"] = "NLA_TRACKS"
        kwargs["export_skins"] = True
        kwargs["export_def_bones"] = False
        kwargs["export_bake_animation"] = True
        kwargs["export_force_sampling"] = True
        kwargs["export_reset_pose_bones"] = True
    bpy.ops.export_scene.gltf(**kwargs)

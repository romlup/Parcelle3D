"""Générateur glTF 2.0 binaire (.glb) minimaliste et strictement conforme.

Conçu pour Twinmotion, Unreal Engine, Blender et Three.js :
  - Système droitier glTF standard : +X = Est, +Y = Haut, -Z = Nord, 1 unité = 1 mètre
  - Hiérarchie nommée (Keep Hierarchy) + matériaux PBR nommés (Collapse by Material)
  - Support complet : normals, UVs, tangents VEC4 (normal maps exactes), normalTexture,
    textures embarquées JPEG/PNG alignées sur 4 octets, et nœuds instanciés (translation/scale)
    pour le remplacement d'arbres dans Twinmotion (Replace Object).
"""

from __future__ import annotations

import json
import struct
from dataclasses import dataclass
from typing import Any, Optional

import numpy as np

ARRAY_BUFFER = 34962
ELEMENT_ARRAY_BUFFER = 34963
FLOAT = 5126
UNSIGNED_INT = 5125
UNSIGNED_SHORT = 5123
TRIANGLES = 4
LINEAR = 9729
LINEAR_MIPMAP_LINEAR = 9987
CLAMP_TO_EDGE = 33071
REPEAT = 10497


@dataclass
class MeshData:
    """Géométrie triangulée indexée pour une primitive glTF."""

    positions: np.ndarray  # (N, 3) float32
    indices: np.ndarray  # (M,) uint32
    normals: Optional[np.ndarray] = None  # (N, 3) float32
    uvs: Optional[np.ndarray] = None  # (N, 2) float32
    tangents: Optional[np.ndarray] = None  # (N, 4) float32

    @property
    def vertex_count(self) -> int:
        return int(self.positions.shape[0])

    @property
    def triangle_count(self) -> int:
        return int(self.indices.size // 3)


def compute_smooth_normals(positions: np.ndarray, indices: np.ndarray) -> np.ndarray:
    """Calcule des normales lissées pondérées par l'aire des triangles."""
    pos = np.asarray(positions, dtype=np.float32)
    idx = np.asarray(indices, dtype=np.int64).reshape(-1, 3)
    normals = np.zeros_like(pos, dtype=np.float32)
    if idx.size == 0 or pos.size == 0:
        return normals
    v0 = pos[idx[:, 0]]
    v1 = pos[idx[:, 1]]
    v2 = pos[idx[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    np.add.at(normals, idx[:, 0], fn)
    np.add.at(normals, idx[:, 1], fn)
    np.add.at(normals, idx[:, 2], fn)
    lengths = np.linalg.norm(normals, axis=1, keepdims=True)
    safe = np.where(lengths > 1e-10, lengths, 1.0)
    normals /= safe
    normals[lengths[:, 0] <= 1e-10] = np.array([0.0, 1.0, 0.0], dtype=np.float32)
    return normals


class MeshCollector:
    """Accumulateur rapide de sous-maillages partageant un même matériau."""

    def __init__(self, with_tangents: bool = False) -> None:
        self._with_tangents = with_tangents
        self._pos: list[np.ndarray] = []
        self._nor: list[np.ndarray] = []
        self._uv: list[np.ndarray] = []
        self._tan: list[np.ndarray] = []
        self._idx: list[np.ndarray] = []
        self._offset = 0

    def add(
        self,
        positions: np.ndarray,
        indices: np.ndarray,
        normals: Optional[np.ndarray] = None,
        uvs: Optional[np.ndarray] = None,
        tangents: Optional[np.ndarray] = None,
    ) -> None:
        if positions.size == 0 or indices.size == 0:
            return
        p = np.asarray(positions, dtype=np.float32)
        i = np.asarray(indices, dtype=np.uint32).ravel()
        n = compute_smooth_normals(p, i) if normals is None else np.asarray(normals, dtype=np.float32)
        u = np.zeros((p.shape[0], 2), dtype=np.float32) if uvs is None else np.asarray(uvs, dtype=np.float32)
        self._pos.append(p)
        self._nor.append(n)
        self._uv.append(u)
        if self._with_tangents:
            if tangents is not None:
                self._tan.append(np.asarray(tangents, dtype=np.float32))
            else:
                t = np.zeros((p.shape[0], 4), dtype=np.float32)
                t[:, 0] = 1.0
                t[:, 3] = 1.0
                self._tan.append(t)
        self._idx.append(i + np.uint32(self._offset))
        self._offset += p.shape[0]

    def build(self) -> Optional[MeshData]:
        if self._offset == 0:
            return None
        return MeshData(
            positions=np.concatenate(self._pos, axis=0),
            normals=np.concatenate(self._nor, axis=0),
            uvs=np.concatenate(self._uv, axis=0),
            tangents=np.concatenate(self._tan, axis=0) if self._with_tangents else None,
            indices=np.concatenate(self._idx, axis=0),
        )


class GLBBuilder:
    """Assemble matériaux, textures, maillages et nœuds en un fichier .glb."""

    def __init__(self, scene_name: str = "Parcelle3D", extras: Optional[dict[str, Any]] = None) -> None:
        self._bin = bytearray()
        self._buffer_views: list[dict[str, Any]] = []
        self._accessors: list[dict[str, Any]] = []
        self._images: list[dict[str, Any]] = []
        self._samplers: list[dict[str, Any]] = []
        self._textures: list[dict[str, Any]] = []
        self._materials: list[dict[str, Any]] = []
        self._meshes: list[dict[str, Any]] = []
        self._nodes: list[dict[str, Any]] = []
        self._root_nodes: list[int] = []
        self._scene_name = scene_name
        self._extras = extras or {}
        self.total_vertices = 0
        self.total_triangles = 0

    def _pad4(self) -> None:
        rem = len(self._bin) % 4
        if rem:
            self._bin.extend(b"\x00" * (4 - rem))

    def _append_bytes(self, data: bytes, target: Optional[int] = None) -> int:
        self._pad4()
        offset = len(self._bin)
        self._bin.extend(data)
        bv: dict[str, Any] = {"buffer": 0, "byteOffset": offset, "byteLength": len(data)}
        if target is not None:
            bv["target"] = target
        idx = len(self._buffer_views)
        self._buffer_views.append(bv)
        return idx

    def add_texture(
        self,
        image_bytes: bytes,
        mime_type: str = "image/jpeg",
        name: str = "Texture",
        clamp: bool = True,
    ) -> int:
        bv_idx = self._append_bytes(image_bytes)
        img_idx = len(self._images)
        self._images.append({"name": name, "bufferView": bv_idx, "mimeType": mime_type})
        wrap = CLAMP_TO_EDGE if clamp else REPEAT
        sampler_idx = len(self._samplers)
        self._samplers.append({
            "magFilter": LINEAR,
            "minFilter": LINEAR_MIPMAP_LINEAR,
            "wrapS": wrap,
            "wrapT": wrap,
        })
        tex_idx = len(self._textures)
        self._textures.append({"name": name, "source": img_idx, "sampler": sampler_idx})
        return tex_idx

    def add_material(
        self,
        name: str,
        base_color: tuple[float, float, float, float] = (1.0, 1.0, 1.0, 1.0),
        metallic: float = 0.0,
        roughness: float = 0.9,
        texture_idx: Optional[int] = None,
        normal_texture_idx: Optional[int] = None,
        normal_scale: float = 1.0,
        double_sided: bool = False,
        alpha_mode: str = "OPAQUE",
        emissive: Optional[tuple[float, float, float]] = None,
    ) -> int:
        pbr: dict[str, Any] = {
            "baseColorFactor": [float(c) for c in base_color],
            "metallicFactor": float(metallic),
            "roughnessFactor": float(roughness),
        }
        if texture_idx is not None:
            pbr["baseColorTexture"] = {"index": texture_idx}
        mat: dict[str, Any] = {
            "name": name,
            "pbrMetallicRoughness": pbr,
            "doubleSided": bool(double_sided),
        }
        if normal_texture_idx is not None:
            mat["normalTexture"] = {"index": normal_texture_idx, "scale": float(normal_scale)}
        if alpha_mode != "OPAQUE":
            mat["alphaMode"] = alpha_mode
        if emissive is not None:
            mat["emissiveFactor"] = [float(c) for c in emissive]
        idx = len(self._materials)
        self._materials.append(mat)
        return idx

    def _add_accessor_vec(self, arr: np.ndarray, acc_type: str, with_bounds: bool = False) -> int:
        data = np.ascontiguousarray(arr, dtype="<f4")
        bv_idx = self._append_bytes(data.tobytes(), target=ARRAY_BUFFER)
        acc: dict[str, Any] = {
            "bufferView": bv_idx,
            "componentType": FLOAT,
            "count": int(data.shape[0]),
            "type": acc_type,
        }
        if with_bounds and data.shape[0] > 0:
            acc["min"] = [float(v) for v in data.min(axis=0)]
            acc["max"] = [float(v) for v in data.max(axis=0)]
        idx = len(self._accessors)
        self._accessors.append(acc)
        return idx

    def _add_accessor_indices(self, indices: np.ndarray, vertex_count: int) -> int:
        flat = np.ascontiguousarray(indices.ravel())
        if vertex_count <= 65535:
            data = flat.astype("<u2")
            ctype = UNSIGNED_SHORT
        else:
            data = flat.astype("<u4")
            ctype = UNSIGNED_INT
        bv_idx = self._append_bytes(data.tobytes(), target=ELEMENT_ARRAY_BUFFER)
        acc = {
            "bufferView": bv_idx,
            "componentType": ctype,
            "count": int(data.size),
            "type": "SCALAR",
        }
        idx = len(self._accessors)
        self._accessors.append(acc)
        return idx

    def add_mesh(self, name: str, primitives: list[tuple[MeshData, int]]) -> Optional[int]:
        gltf_prims = []
        for mesh, mat_idx in primitives:
            if mesh is None or mesh.vertex_count == 0 or mesh.triangle_count == 0:
                continue
            attrs: dict[str, int] = {
                "POSITION": self._add_accessor_vec(mesh.positions, "VEC3", with_bounds=True),
            }
            if mesh.normals is not None:
                attrs["NORMAL"] = self._add_accessor_vec(mesh.normals, "VEC3")
            if mesh.uvs is not None:
                attrs["TEXCOORD_0"] = self._add_accessor_vec(mesh.uvs, "VEC2")
            if mesh.tangents is not None:
                attrs["TANGENT"] = self._add_accessor_vec(mesh.tangents, "VEC4")
            idx_acc = self._add_accessor_indices(mesh.indices, mesh.vertex_count)
            gltf_prims.append({
                "attributes": attrs,
                "indices": idx_acc,
                "material": mat_idx,
                "mode": TRIANGLES,
            })
            self.total_vertices += mesh.vertex_count
            self.total_triangles += mesh.triangle_count
        if not gltf_prims:
            return None
        mesh_idx = len(self._meshes)
        self._meshes.append({"name": name, "primitives": gltf_prims})
        return mesh_idx

    def add_node(
        self,
        name: str,
        mesh_idx: Optional[int] = None,
        children: Optional[list[int]] = None,
        root: bool = True,
        translation: Optional[tuple[float, float, float]] = None,
        scale: Optional[tuple[float, float, float]] = None,
        extras: Optional[dict[str, Any]] = None,
    ) -> int:
        node: dict[str, Any] = {"name": name}
        if mesh_idx is not None:
            node["mesh"] = mesh_idx
        if children:
            node["children"] = list(children)
        if translation is not None:
            node["translation"] = [float(round(v, 3)) for v in translation]
        if scale is not None:
            node["scale"] = [float(round(v, 3)) for v in scale]
        if extras:
            node["extras"] = extras
        idx = len(self._nodes)
        self._nodes.append(node)
        if root:
            self._root_nodes.append(idx)
        return idx

    def to_bytes(self) -> bytes:
        self._pad4()
        gltf: dict[str, Any] = {
            "asset": {
                "version": "2.0",
                "generator": "Parcelle3D v2 (IGN Geoplateforme -> Twinmotion)",
                "copyright": "© IGN Géoplateforme — Licence Ouverte 2.0",
                "extras": self._extras,
            },
            "scene": 0,
            "scenes": [{"name": self._scene_name, "nodes": self._root_nodes, "extras": self._extras}],
            "nodes": self._nodes,
            "meshes": self._meshes,
            "materials": self._materials,
            "accessors": self._accessors,
            "bufferViews": self._buffer_views,
            "buffers": [{"byteLength": len(self._bin)}],
        }
        if self._textures:
            gltf["textures"] = self._textures
            gltf["images"] = self._images
            gltf["samplers"] = self._samplers

        json_bytes = json.dumps(gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        json_pad = (4 - (len(json_bytes) % 4)) % 4
        json_bytes += b" " * json_pad

        total_length = 12 + 8 + len(json_bytes) + 8 + len(self._bin)
        header = struct.pack("<III", 0x46546C67, 2, total_length)
        json_chunk = struct.pack("<II", len(json_bytes), 0x4E4F534A) + json_bytes
        bin_chunk = struct.pack("<II", len(self._bin), 0x004E4942) + bytes(self._bin)
        return header + json_chunk + bin_chunk

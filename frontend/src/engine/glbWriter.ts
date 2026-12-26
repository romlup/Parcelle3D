/**
 * Générateur glTF 2.0 binaire (.glb) strictement conforme (port TypeScript de glb_writer.py).
 */

const ARRAY_BUFFER = 34962;
const ELEMENT_ARRAY_BUFFER = 34963;
const FLOAT = 5126;
const UNSIGNED_INT = 5125;
const UNSIGNED_SHORT = 5123;
const TRIANGLES = 4;
const LINEAR = 9729;
const LINEAR_MIPMAP_LINEAR = 9987;
const CLAMP_TO_EDGE = 33071;
const REPEAT = 10497;

export interface MeshData {
  positions: Float32Array; // N * 3
  indices: Uint32Array; // M
  normals: Float32Array | null; // N * 3
  uvs: Float32Array | null; // N * 2
  tangents: Float32Array | null; // N * 4
  vertexCount: number;
  triangleCount: number;
}

export function makeMeshData(
  positions: Float32Array,
  indices: Uint32Array,
  normals: Float32Array | null = null,
  uvs: Float32Array | null = null,
  tangents: Float32Array | null = null
): MeshData {
  return {
    positions,
    indices,
    normals,
    uvs,
    tangents,
    vertexCount: Math.floor(positions.length / 3),
    triangleCount: Math.floor(indices.length / 3),
  };
}

export function computeSmoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  const nTri = Math.floor(indices.length / 3);
  for (let t = 0; t < nTri; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    const ax = positions[i1] - positions[i0];
    const ay = positions[i1 + 1] - positions[i0 + 1];
    const az = positions[i1 + 2] - positions[i0 + 2];
    const bx = positions[i2] - positions[i0];
    const by = positions[i2 + 1] - positions[i0 + 1];
    const bz = positions[i2 + 2] - positions[i0 + 2];
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const nz = ax * by - ay * bx;
    normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
    normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
    normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
  }
  const nVert = Math.floor(positions.length / 3);
  for (let v = 0; v < nVert; v++) {
    const k = v * 3;
    const ln = Math.hypot(normals[k], normals[k + 1], normals[k + 2]);
    if (ln > 1e-10) {
      normals[k] /= ln;
      normals[k + 1] /= ln;
      normals[k + 2] /= ln;
    } else {
      normals[k] = 0;
      normals[k + 1] = 1;
      normals[k + 2] = 0;
    }
  }
  return normals;
}

export class MeshCollector {
  private withTangents: boolean;
  private posChunks: Float32Array[] = [];
  private norChunks: Float32Array[] = [];
  private uvChunks: Float32Array[] = [];
  private tanChunks: Float32Array[] = [];
  private idxChunks: Uint32Array[] = [];
  private offset = 0;
  private totalIdx = 0;

  constructor(withTangents = false) {
    this.withTangents = withTangents;
  }

  add(
    positions: Float32Array,
    indices: Uint32Array,
    normals: Float32Array | null = null,
    uvs: Float32Array | null = null,
    tangents: Float32Array | null = null
  ): void {
    const nVert = Math.floor(positions.length / 3);
    if (nVert === 0 || indices.length === 0) return;
    const nor = normals ?? computeSmoothNormals(positions, indices);
    const uv = uvs ?? new Float32Array(nVert * 2);
    this.posChunks.push(positions);
    this.norChunks.push(nor);
    this.uvChunks.push(uv);
    if (this.withTangents) {
      if (tangents) {
        this.tanChunks.push(tangents);
      } else {
        const t = new Float32Array(nVert * 4);
        for (let i = 0; i < nVert; i++) {
          t[i * 4] = 1;
          t[i * 4 + 3] = 1;
        }
        this.tanChunks.push(t);
      }
    }
    const shifted = new Uint32Array(indices.length);
    const off = this.offset;
    for (let i = 0; i < indices.length; i++) shifted[i] = indices[i] + off;
    this.idxChunks.push(shifted);
    this.offset += nVert;
    this.totalIdx += indices.length;
  }

  build(): MeshData | null {
    if (this.offset === 0 || this.totalIdx === 0) return null;
    const pos = concatF32(this.posChunks, this.offset * 3);
    const nor = concatF32(this.norChunks, this.offset * 3);
    const uv = concatF32(this.uvChunks, this.offset * 2);
    const tan = this.withTangents ? concatF32(this.tanChunks, this.offset * 4) : null;
    const idx = new Uint32Array(this.totalIdx);
    let p = 0;
    for (const c of this.idxChunks) {
      idx.set(c, p);
      p += c.length;
    }
    return makeMeshData(pos, idx, nor, uv, tan);
  }
}

function concatF32(chunks: Float32Array[], totalLen: number): Float32Array {
  const out = new Float32Array(totalLen);
  let p = 0;
  for (const c of chunks) {
    out.set(c, p);
    p += c.length;
  }
  return out;
}

export class GLBBuilder {
  private binChunks: Uint8Array[] = [];
  private binLen = 0;
  private bufferViews: Record<string, unknown>[] = [];
  private accessors: Record<string, unknown>[] = [];
  private images: Record<string, unknown>[] = [];
  private samplers: Record<string, unknown>[] = [];
  private textures: Record<string, unknown>[] = [];
  private materials: Record<string, unknown>[] = [];
  private meshes: Record<string, unknown>[] = [];
  private nodes: Record<string, unknown>[] = [];
  private rootNodes: number[] = [];
  private sceneName: string;
  private extras: Record<string, unknown>;
  public totalVertices = 0;
  public totalTriangles = 0;

  constructor(sceneName = 'Parcelle3D', extras: Record<string, unknown> = {}) {
    this.sceneName = sceneName;
    this.extras = extras;
  }

  private pad4(): void {
    const rem = this.binLen % 4;
    if (rem) {
      const pad = new Uint8Array(4 - rem);
      this.binChunks.push(pad);
      this.binLen += pad.byteLength;
    }
  }

  private appendBytes(bytes: Uint8Array, target?: number): number {
    this.pad4();
    const offset = this.binLen;
    this.binChunks.push(bytes);
    this.binLen += bytes.byteLength;
    const bv: Record<string, unknown> = { buffer: 0, byteOffset: offset, byteLength: bytes.byteLength };
    if (target !== undefined) bv.target = target;
    const idx = this.bufferViews.length;
    this.bufferViews.push(bv);
    return idx;
  }

  addTexture(bytes: Uint8Array, mimeType = 'image/jpeg', name = 'Texture', clamp = true): number {
    const bvIdx = this.appendBytes(bytes);
    const imgIdx = this.images.length;
    this.images.push({ name, bufferView: bvIdx, mimeType });
    const wrap = clamp ? CLAMP_TO_EDGE : REPEAT;
    const samplerIdx = this.samplers.length;
    this.samplers.push({
      magFilter: LINEAR,
      minFilter: LINEAR_MIPMAP_LINEAR,
      wrapS: wrap,
      wrapT: wrap,
    });
    const texIdx = this.textures.length;
    this.textures.push({ name, source: imgIdx, sampler: samplerIdx });
    return texIdx;
  }

  addMaterial(opts: {
    name: string;
    baseColor?: [number, number, number, number];
    metallic?: number;
    roughness?: number;
    textureIdx?: number | null;
    normalTextureIdx?: number | null;
    normalScale?: number;
    doubleSided?: boolean;
    alphaMode?: string;
    emissive?: [number, number, number];
  }): number {
    const pbr: Record<string, unknown> = {
      baseColorFactor: opts.baseColor ?? [1, 1, 1, 1],
      metallicFactor: opts.metallic ?? 0,
      roughnessFactor: opts.roughness ?? 0.9,
    };
    if (opts.textureIdx != null) pbr.baseColorTexture = { index: opts.textureIdx };
    const mat: Record<string, unknown> = {
      name: opts.name,
      pbrMetallicRoughness: pbr,
      doubleSided: Boolean(opts.doubleSided),
    };
    if (opts.normalTextureIdx != null) {
      mat.normalTexture = { index: opts.normalTextureIdx, scale: opts.normalScale ?? 1 };
    }
    if (opts.alphaMode && opts.alphaMode !== 'OPAQUE') mat.alphaMode = opts.alphaMode;
    if (opts.emissive) mat.emissiveFactor = opts.emissive;
    const idx = this.materials.length;
    this.materials.push(mat);
    return idx;
  }

  private addAccessorVec(arr: Float32Array, comps: number, accType: string, withBounds = false): number {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const bvIdx = this.appendBytes(bytes, ARRAY_BUFFER);
    const count = Math.floor(arr.length / comps);
    const acc: Record<string, unknown> = { bufferView: bvIdx, componentType: FLOAT, count, type: accType };
    if (withBounds && count > 0) {
      const mn = new Array<number>(comps).fill(Infinity);
      const mx = new Array<number>(comps).fill(-Infinity);
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < comps; c++) {
          const v = arr[i * comps + c];
          if (v < mn[c]) mn[c] = v;
          if (v > mx[c]) mx[c] = v;
        }
      }
      acc.min = mn;
      acc.max = mx;
    }
    const idx = this.accessors.length;
    this.accessors.push(acc);
    return idx;
  }

  private addAccessorIndices(indices: Uint32Array, vertexCount: number): number {
    let bytes: Uint8Array;
    let ctype: number;
    if (vertexCount <= 65535) {
      const u16 = new Uint16Array(indices.length);
      u16.set(indices);
      bytes = new Uint8Array(u16.buffer);
      ctype = UNSIGNED_SHORT;
    } else {
      bytes = new Uint8Array(indices.buffer, indices.byteOffset, indices.byteLength);
      ctype = UNSIGNED_INT;
    }
    const bvIdx = this.appendBytes(bytes, ELEMENT_ARRAY_BUFFER);
    const idx = this.accessors.length;
    this.accessors.push({ bufferView: bvIdx, componentType: ctype, count: indices.length, type: 'SCALAR' });
    return idx;
  }

  addMesh(name: string, primitives: [MeshData | null, number][]): number | null {
    const gltfPrims: Record<string, unknown>[] = [];
    for (const [mesh, matIdx] of primitives) {
      if (!mesh || mesh.vertexCount === 0 || mesh.triangleCount === 0) continue;
      const attrs: Record<string, number> = {
        POSITION: this.addAccessorVec(mesh.positions, 3, 'VEC3', true),
      };
      if (mesh.normals) attrs.NORMAL = this.addAccessorVec(mesh.normals, 3, 'VEC3');
      if (mesh.uvs) attrs.TEXCOORD_0 = this.addAccessorVec(mesh.uvs, 2, 'VEC2');
      if (mesh.tangents) attrs.TANGENT = this.addAccessorVec(mesh.tangents, 4, 'VEC4');
      gltfPrims.push({
        attributes: attrs,
        indices: this.addAccessorIndices(mesh.indices, mesh.vertexCount),
        material: matIdx,
        mode: TRIANGLES,
      });
      this.totalVertices += mesh.vertexCount;
      this.totalTriangles += mesh.triangleCount;
    }
    if (gltfPrims.length === 0) return null;
    const idx = this.meshes.length;
    this.meshes.push({ name, primitives: gltfPrims });
    return idx;
  }

  addNode(opts: {
    name: string;
    meshIdx?: number | null;
    children?: number[];
    root?: boolean;
    translation?: [number, number, number];
    scale?: [number, number, number];
  }): number {
    const node: Record<string, unknown> = { name: opts.name };
    if (opts.meshIdx != null) node.mesh = opts.meshIdx;
    if (opts.children && opts.children.length > 0) node.children = opts.children;
    if (opts.translation) node.translation = opts.translation.map((v) => Math.round(v * 1000) / 1000);
    if (opts.scale) node.scale = opts.scale.map((v) => Math.round(v * 1000) / 1000);
    const idx = this.nodes.length;
    this.nodes.push(node);
    if (opts.root !== false) this.rootNodes.push(idx);
    return idx;
  }

  toBytes(): Uint8Array {
    this.pad4();
    const gltf: Record<string, unknown> = {
      asset: {
        version: '2.0',
        generator: 'Parcelle3D v2 Web (IGN Geoplateforme -> Twinmotion)',
        copyright: '© IGN Géoplateforme — Licence Ouverte 2.0',
        extras: this.extras,
      },
      scene: 0,
      scenes: [{ name: this.sceneName, nodes: this.rootNodes, extras: this.extras }],
      nodes: this.nodes,
      meshes: this.meshes,
      materials: this.materials,
      accessors: this.accessors,
      bufferViews: this.bufferViews,
      buffers: [{ byteLength: this.binLen }],
    };
    if (this.textures.length > 0) {
      gltf.textures = this.textures;
      gltf.images = this.images;
      gltf.samplers = this.samplers;
    }

    const enc = new TextEncoder();
    const jsonRaw = enc.encode(JSON.stringify(gltf));
    const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
    const jsonLen = jsonRaw.byteLength + jsonPad;
    const totalLen = 12 + 8 + jsonLen + 8 + this.binLen;

    const out = new Uint8Array(totalLen);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, totalLen, true);
    dv.setUint32(12, jsonLen, true);
    dv.setUint32(16, 0x4e4f534a, true);
    out.set(jsonRaw, 20);
    for (let i = 0; i < jsonPad; i++) out[20 + jsonRaw.byteLength + i] = 0x20;
    const binHeaderOff = 20 + jsonLen;
    dv.setUint32(binHeaderOff, this.binLen, true);
    dv.setUint32(binHeaderOff + 4, 0x004e4942, true);
    let cursor = binHeaderOff + 8;
    for (const c of this.binChunks) {
      out.set(c, cursor);
      cursor += c.byteLength;
    }
    return out;
  }
}

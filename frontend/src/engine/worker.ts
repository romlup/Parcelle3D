/**
 * Web Worker dédié au calcul 3D (IGN -> GLB + annexes) sans bloquer l'interface.
 * Transfère les ArrayBuffers (zero-copy) vers le thread principal.
 */

import type { BuildOptions, ExportMeta, ParcelInfo } from '../types';
import { runBuildPipeline } from './pipeline';

export type WorkerRequest = {
  type: 'build';
  taskId: string;
  parcels: ParcelInfo[];
  options: BuildOptions;
};

export type WorkerResponse =
  | { type: 'progress'; taskId: string; progress: number; message: string }
  | { type: 'done'; taskId: string; meta: ExportMeta; glb: ArrayBuffer; assets: Record<string, ArrayBuffer> }
  | { type: 'error'; taskId: string; error: string };

interface WorkerScope {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (msg: WorkerResponse, transfer?: Transferable[]) => void;
}

const ctx = globalThis as unknown as WorkerScope;

function toOwnedBuffer(u8: Uint8Array): ArrayBuffer {
  if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength && u8.buffer instanceof ArrayBuffer) {
    return u8.buffer;
  }
  return u8.slice().buffer;
}

ctx.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (!msg || msg.type !== 'build') return;
  const { taskId, parcels, options } = msg;
  try {
    const out = await runBuildPipeline(parcels, options, (progress, message) => {
      ctx.postMessage({ type: 'progress', taskId, progress, message });
    });
    const glbBuf = toOwnedBuffer(out.glb);
    const seen = new Set<ArrayBuffer>([glbBuf]);
    const transfer: Transferable[] = [glbBuf];
    const assetsBuf: Record<string, ArrayBuffer> = {};
    for (const [k, v] of Object.entries(out.assets)) {
      let ab = toOwnedBuffer(v);
      // Si deux entrées partagent le même buffer (ex. ortho_coeur_hd.jpg), cloner pour le transfert
      if (seen.has(ab)) ab = ab.slice(0);
      seen.add(ab);
      assetsBuf[k] = ab;
      transfer.push(ab);
    }
    ctx.postMessage({ type: 'done', taskId, meta: out.meta, glb: glbBuf, assets: assetsBuf }, transfer);
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    ctx.postMessage({ type: 'error', taskId, error: text || 'Erreur interne du moteur 3D.' });
  }
};

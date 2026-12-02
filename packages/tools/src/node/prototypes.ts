/**
 * Loading of the recognition prototype index written by `scripts/prototypes.ts` + `scripts/py/embed.py`
 * (`<dir>/{manifest.json,meta.json,prototypes.f32,text.f32,classes.json}`) and of `.npy` float32 matrices
 * (the sidecar writes the crop embeddings of an analysis as `embeddings.npy`).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type PrototypeIndex, buildPrototypeIndex, readF32 } from '../recognize/fuse.ts';

async function readFloat32(path: string, dim: number): Promise<Float32Array> {
  const b = await readFile(path);
  return readF32(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer, dim);
}

/** Null when the index has not been built (recognition then falls back to the sidecar's text scores). */
export async function loadPrototypeIndex(dir: string): Promise<PrototypeIndex | null> {
  try {
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as {
      dim: number;
      classes: string[];
    };
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as {
      classId: string;
    }[];
    return buildPrototypeIndex({
      dim: meta.dim,
      classIds: meta.classes,
      text: await readFloat32(join(dir, 'text.f32'), meta.dim),
      protos: await readFloat32(join(dir, 'prototypes.f32'), meta.dim),
      protoClassIds: manifest.map((m) => m.classId),
    });
  } catch {
    return null;
  }
}

/** Rows of a 2-D little-endian float32 `.npy` file. */
export async function readNpyFloat32(
  path: string,
): Promise<{ rows: number; dim: number; data: Float32Array }> {
  const b = await readFile(path);
  const bytes = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  if (bytes[0] !== 0x93 || String.fromCharCode(...bytes.subarray(1, 6)) !== 'NUMPY') {
    throw new Error(`${path} is not an .npy file`);
  }
  const major = bytes[6] ?? 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = major === 1 ? view.getUint16(8, true) : view.getUint32(8, true);
  const start = (major === 1 ? 10 : 12) + headerLen;
  const header = new TextDecoder().decode(bytes.subarray(major === 1 ? 10 : 12, start));
  if (!/'descr':\s*'<f4'/.test(header) || /'fortran_order':\s*True/.test(header)) {
    throw new Error(`${path}: only C-order little-endian float32 is supported`);
  }
  const shape = /'shape':\s*\((\d+),\s*(\d+)\)/.exec(header);
  if (!shape) throw new Error(`${path}: expected a 2-D array`);
  const rows = Number(shape[1]);
  const dim = Number(shape[2]);
  const data = new Float32Array(bytes.slice(start, start + rows * dim * 4).buffer);
  return { rows, dim, data };
}

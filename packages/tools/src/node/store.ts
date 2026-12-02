/**
 * User tool library on disk (single writer: the daemon).
 *
 *   <root>/<id>/tool.json  model.glb  model-lod1.glb  thumb.webp  source/<files>
 *   <root>/.trash/<id>-<ts>/   removed tools are moved here, never unlinked
 *
 * Writes are atomic per file (tmp + rename); `tool.json` is written last so a half-written tool is never listed.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Lod, type ToolModel } from '../model.ts';
import { exportGlb } from '../glb.ts';
import { CustomToolSchema, type CustomTool, ToolIdSchema } from '../custom/schema.ts';
import { renderThumbWebp } from './thumb.ts';

export class ToolStoreError extends Error {
  readonly code: 'not_found' | 'exists' | 'invalid_id' | 'corrupt';
  constructor(code: ToolStoreError['code'], message: string) {
    super(message);
    this.name = 'ToolStoreError';
    this.code = code;
  }
}

export interface ToolSummary {
  id: string;
  name: CustomTool['name'];
  classId: string | null;
  dimensionsMm: CustomTool['dimensionsMm'];
  confidence: number;
  createdAt: string;
  updatedAt: string;
  triangles: number;
}

export interface SourceFile {
  name: string;
  bytes: Uint8Array;
}

export interface ToolFiles {
  model: ToolModel;
  modelLod1: ToolModel;
}

const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/;

export function toolsRoot(home: string): string {
  return join(home, 'tools');
}

async function writeAtomic(path: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

export function summarize(tool: CustomTool): ToolSummary {
  return {
    id: tool.id,
    name: tool.name,
    classId: tool.classId,
    dimensionsMm: tool.dimensionsMm,
    confidence: tool.fit.confidence,
    createdAt: tool.createdAt,
    updatedAt: tool.updatedAt,
    triangles: tool.model.triangles,
  };
}

export class ToolStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private dir(id: string): string {
    if (!ToolIdSchema.safeParse(id).success)
      throw new ToolStoreError('invalid_id', `bad tool id: ${id}`);
    return join(this.root, id);
  }

  async list(): Promise<ToolSummary[]> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const out: ToolSummary[] = [];
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const tool = await this.get(e.name).catch(() => null);
      if (tool) out.push(summarize(tool));
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async get(id: string): Promise<CustomTool> {
    const raw = await readFile(join(this.dir(id), 'tool.json'), 'utf8').catch(() => null);
    if (raw === null) throw new ToolStoreError('not_found', `no tool ${id}`);
    const parsed = CustomToolSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new ToolStoreError('corrupt', `tool ${id} has an invalid tool.json`);
    return parsed.data;
  }

  async exists(id: string): Promise<boolean> {
    return this.get(id).then(
      () => true,
      () => false,
    );
  }

  /** Unused id derived from `base` (`screwdriver`, `screwdriver-2`, ...). */
  async freeId(base: string): Promise<string> {
    const stem =
      base
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48) || 'tool';
    for (let n = 1; n < 10_000; n++) {
      const id = n === 1 ? stem : `${stem}-${n}`;
      if (!(await this.exists(id))) return id;
    }
    throw new ToolStoreError('exists', `no free id for ${base}`);
  }

  /** Write the model files and tool.json of `tool` (the `model` section is filled in here). */
  async save(
    tool: Omit<CustomTool, 'model'>,
    files: ToolFiles,
    sources: readonly SourceFile[] = [],
  ): Promise<CustomTool> {
    const dir = this.dir(tool.id);
    await mkdir(join(dir, 'source'), { recursive: true });
    for (const s of sources) {
      if (!SAFE_FILE.test(s.name))
        throw new ToolStoreError('invalid_id', `bad source file name: ${s.name}`);
      await writeAtomic(join(dir, 'source', s.name), s.bytes);
    }
    await writeAtomic(join(dir, 'model.glb'), exportGlb(files.model, { custom: tool.id }));
    await writeAtomic(join(dir, 'model-lod1.glb'), exportGlb(files.modelLod1, { custom: tool.id }));
    await writeAtomic(join(dir, 'thumb.webp'), await renderThumbWebp(files.model));
    const b = files.model.bounds;
    const full: CustomTool = {
      ...tool,
      model: {
        glb: 'model.glb',
        glbLod1: 'model-lod1.glb',
        thumb: 'thumb.webp',
        triangles: files.model.triangles,
        bboxMm: { min: [b.min[0], b.min[1], b.min[2]], max: [b.max[0], b.max[1], b.max[2]] },
      },
    };
    CustomToolSchema.parse(full);
    await writeAtomic(join(dir, 'tool.json'), `${JSON.stringify(full, null, 2)}\n`);
    return full;
  }

  async file(
    id: string,
    which: 'glb' | 'glbLod1' | 'thumb',
  ): Promise<{ path: string; mime: string }> {
    const tool = await this.get(id);
    const name = tool.model[which];
    return {
      path: join(this.dir(id), name),
      mime: which === 'thumb' ? 'image/webp' : 'model/gltf-binary',
    };
  }

  async sourceFile(id: string, name: string): Promise<string> {
    if (!SAFE_FILE.test(name)) throw new ToolStoreError('not_found', 'no such source');
    await this.get(id);
    return join(this.dir(id), 'source', name);
  }

  /** Move to `.trash` (recoverable). */
  async remove(id: string): Promise<string> {
    const dir = this.dir(id);
    await this.get(id);
    const trash = join(this.root, '.trash');
    await mkdir(trash, { recursive: true });
    const target = join(trash, `${id}-${Date.now()}`);
    await rename(dir, target);
    return target;
  }

  /** Permanently delete the trash (test helper / explicit purge). */
  async purgeTrash(): Promise<void> {
    await rm(join(this.root, '.trash'), { recursive: true, force: true });
  }
}

export type { Lod };

/**
 * Import drafts on disk and the analyse / review / commit pipeline.
 *
 *   <root>/<draft id>/draft.json
 *                     photos/<n>.<ext>            uploaded originals
 *                     vision/<n>/                 sidecar result directory of photo n (objects.json, masks, crops, ...)
 *                     preview/<key>.glb|.webp     fitted preview of every object
 *
 * analyze:  photo -> sidecar `photo_to_objects` -> per object: class suggestions (prototype fusion), fit, preview
 * review:   patch (rename, discard, class override, real dimensions), group (same tool in several photos),
 *           merge / split (sidecar edit ops)
 * commit:   accepted objects -> `ToolStore` (tool.json + GLBs + thumbnail + source crops)
 */
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import {
  type CalibrationInput,
  type Draft,
  type DraftObject,
  type DraftObjectPatch,
  DraftSchema,
} from '../custom/draft.ts';
import { type FittedObject, fitObject } from '../custom/create.ts';
import { type ColorSegment, type CustomTool, type ObservedProfile } from '../custom/schema.ts';
import { exportGlb } from '../glb.ts';
import { getToolClass, hasToolClass } from '../registry.ts';
import { type PrototypeIndex, suggestClasses } from '../recognize/fuse.ts';
import { readNpyFloat32 } from './prototypes.ts';
import { ToolStore, type ToolSummary } from './store.ts';
import { renderThumbWebp } from './thumb.ts';
import type { SidecarObject, VisionPort } from './vision-port.ts';

export class DraftError extends Error {
  readonly code: 'not_found' | 'invalid' | 'conflict' | 'unsupported_media';
  constructor(code: DraftError['code'], message: string) {
    super(message);
    this.name = 'DraftError';
    this.code = code;
  }
}

const PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);

/** JPEG / PNG / WebP / HEIC by magic bytes; returns the file extension to store. */
export function sniffPhotoExtension(bytes: Uint8Array): string | null {
  if (bytes.length > 12) {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return '.jpg';
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
      return '.png';
    const tag = (o: number): string => String.fromCharCode(...bytes.subarray(o, o + 4));
    if (tag(0) === 'RIFF' && tag(8) === 'WEBP') return '.webp';
    if (
      tag(4) === 'ftyp' &&
      ['heic', 'heix', 'hevc', 'mif1', 'msf1', 'heim', 'heis'].includes(tag(8))
    )
      return '.heic';
  }
  return null;
}

async function writeAtomic(path: string, data: Uint8Array | string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

export interface DraftDeps {
  drafts: DraftStore;
  tools: ToolStore;
  vision: VisionPort;
  /** Null until `scripts/prototypes.ts` + `embed.py` built it: suggestions then use the sidecar's text scores. */
  index: PrototypeIndex | null;
  categoriesPath: string;
}

export class DraftStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  dir(id: string): string {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id))
      throw new DraftError('invalid', `bad draft id: ${id}`);
    return join(this.root, id);
  }

  async create(input: {
    mode: Draft['mode'];
    calibration: CalibrationInput | null;
    photos: readonly { name: string; bytes: Uint8Array }[];
  }): Promise<Draft> {
    if (input.photos.length === 0)
      throw new DraftError('invalid', 'at least one photo is required');
    const id = `d-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
    const dir = this.dir(id);
    await mkdir(join(dir, 'photos'), { recursive: true });
    const photos: Draft['photos'] = [];
    for (const [index, p] of input.photos.entries()) {
      const ext = sniffPhotoExtension(p.bytes);
      if (!ext)
        throw new DraftError('unsupported_media', `${p.name}: not a JPEG, PNG, WebP or HEIC photo`);
      const file = `photos/${index}${ext}`;
      await writeAtomic(join(dir, file), p.bytes);
      photos.push({
        index,
        file,
        name: basename(p.name).slice(0, 120) || `photo-${index}${ext}`,
        sha256: createHash('sha256').update(p.bytes).digest('hex'),
        mmPerPx: null,
        calibrationMethod: null,
      });
    }
    const now = new Date().toISOString();
    const draft: Draft = {
      version: 1,
      id,
      createdAt: now,
      updatedAt: now,
      state: 'created',
      mode: input.mode,
      photos,
      calibration: input.calibration,
      objects: [],
    };
    await this.save(draft);
    return draft;
  }

  async get(id: string): Promise<Draft> {
    const raw = await readFile(join(this.dir(id), 'draft.json'), 'utf8').catch(() => null);
    if (raw === null) throw new DraftError('not_found', `no draft ${id}`);
    return DraftSchema.parse(JSON.parse(raw));
  }

  async save(draft: Draft): Promise<void> {
    draft.updatedAt = new Date().toISOString();
    await writeAtomic(
      join(this.dir(draft.id), 'draft.json'),
      `${JSON.stringify(draft, null, 1)}\n`,
    );
  }

  async remove(id: string): Promise<void> {
    await this.get(id);
    await rm(this.dir(id), { recursive: true, force: true });
  }

  /** Absolute path of a file inside a draft (traversal-safe: only known relative names). */
  async file(id: string, relative: string): Promise<string> {
    const draft = await this.get(id);
    const allowed = new Set<string>();
    for (const p of draft.photos) {
      allowed.add(p.file);
      if (p.overlay) allowed.add(p.overlay);
    }
    for (const o of draft.objects) {
      for (const v of [
        o.images.crop,
        o.images.cutout,
        o.images.mask,
        o.preview?.glb,
        o.preview?.thumb,
      ]) {
        if (v) allowed.add(v);
      }
    }
    if (!allowed.has(relative))
      throw new DraftError('not_found', `no file ${relative} in draft ${id}`);
    return join(this.dir(id), relative);
  }
}

// --- analysis -------------------------------------------------------------------------------------------------

function toObservation(o: SidecarObject): DraftObject['observation'] {
  if (!o.profile) return null;
  const profile: ObservedProfile = {
    lengthMm: o.profile.length_mm,
    stations: o.profile.stations.map((s) => ({
      t: Math.min(1, Math.max(0, s.t)),
      lo: s.lo_mm,
      hi: s.hi_mm,
    })),
  };
  const colors: ColorSegment[] = (o.colours?.parts ?? []).map((p) => ({
    t0: Math.min(1, Math.max(0, p.t0)),
    t1: Math.min(1, Math.max(0, p.t1)),
    hex: /^#[0-9a-f]{6}$/i.test(p.hex) ? p.hex.toLowerCase() : '#6c7077',
    weight: Math.min(1, Math.max(0, p.area_frac ?? 0)),
  }));
  return { profile, colors, ...(o.profile.kind ? { profileKind: o.profile.kind } : {}) };
}

async function suggestionsFor(
  deps: DraftDeps,
  outDir: string,
  o: SidecarObject,
  cache: Map<string, Awaited<ReturnType<typeof readNpyFloat32>>>,
): Promise<DraftObject['suggestions']> {
  if (deps.index && o.embedding) {
    const file = join(outDir, o.embedding.file);
    let m = cache.get(file);
    if (!m) {
      m = await readNpyFloat32(file);
      cache.set(file, m);
    }
    if (m.dim === deps.index.dim && o.embedding.row < m.rows) {
      const e = m.data.subarray(o.embedding.row * m.dim, (o.embedding.row + 1) * m.dim);
      return suggestClasses(deps.index, e)
        .slice(0, 5)
        .map((s) => ({ classId: s.classId, score: s.score }));
    }
  }
  const topk = (o.class?.topk ?? []).filter((t) => t.toolClass);
  const max = Math.max(...topk.map((t) => t.score), 0);
  const exps = topk.map((t) => Math.exp((t.score - max) / 2));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return topk.map((t, i) => ({ classId: t.toolClass as string, score: (exps[i] ?? 0) / sum }));
}

function copyOptional(rel: string | null | undefined, photoIndex: number): string | undefined {
  return rel ? `vision/${photoIndex}/${rel}` : undefined;
}

function newObject(photoIndex: number, o: SidecarObject, key: string): DraftObject {
  const crop = copyOptional(o.cropOriented ?? o.crop?.path, photoIndex);
  const cutout = copyOptional(o.cutoutOriented ?? o.cutout, photoIndex);
  const mask = copyOptional(o.mask, photoIndex);
  return {
    key,
    photo: photoIndex,
    objectId: o.id,
    alsoSeenIn: [],
    status: 'pending',
    name: {},
    suggestions: [],
    classId: null,
    classOverridden: false,
    observation: toObservation(o),
    fit: null,
    dimensionsMm: null,
    needsScale: !o.profile,
    images: { ...(crop ? { crop } : {}), ...(cutout ? { cutout } : {}), ...(mask ? { mask } : {}) },
    preview: null,
  };
}

/** Fit an object from its stored observation and write the preview files. */
export async function refitObject(
  deps: DraftDeps,
  draft: Draft,
  obj: DraftObject,
): Promise<FittedObject | null> {
  if (!obj.observation) {
    obj.fit = null;
    obj.dimensionsMm = null;
    obj.preview = null;
    return null;
  }
  const pool = obj.suggestions.filter((s) => hasToolClass(s.classId));
  const fitted = fitObject(
    {
      profile: obj.observation.profile,
      colors: obj.observation.colors,
      candidates: pool,
      dimensionsMm: obj.userDimensions ?? {},
      dimensionSource: obj.userDimensions ? 'user' : 'photo',
      ...(obj.observation.profileKind ? { profileKind: obj.observation.profileKind } : {}),
    },
    obj.classOverridden ? { classId: obj.classId } : {},
  );
  obj.classId = fitted.classId;
  obj.fit = {
    method: fitted.fit.method,
    iou: fitted.fit.iou,
    confidence: fitted.fit.confidence,
    alternatives: fitted.alternatives,
  };
  obj.dimensionsMm = {
    length: fitted.dimensionsMm.length,
    width: fitted.dimensionsMm.width,
    thickness: fitted.dimensionsMm.thickness,
  };
  const dir = join(deps.drafts.dir(draft.id), 'preview');
  await mkdir(dir, { recursive: true });
  const stem = obj.key.replace(/[^A-Za-z0-9_.-]/g, '_');
  await writeAtomic(
    join(dir, `${stem}.glb`),
    exportGlb(fitted.modelLod1, { draft: draft.id, key: obj.key }),
  );
  await writeAtomic(join(dir, `${stem}.webp`), await renderThumbWebp(fitted.modelLod1));
  obj.preview = { glb: `preview/${stem}.glb`, thumb: `preview/${stem}.webp` };
  return fitted;
}

export interface AnalyzeOptions {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, message: string) => void;
}

export async function analyzeDraft(
  deps: DraftDeps,
  draftId: string,
  options: AnalyzeOptions = {},
): Promise<Draft> {
  const draft = await deps.drafts.get(draftId);
  draft.state = 'analyzing';
  delete draft.error;
  draft.objects = [];
  await deps.drafts.save(draft);
  const dir = deps.drafts.dir(draftId);
  try {
    const embeddings = new Map<string, Awaited<ReturnType<typeof readNpyFloat32>>>();
    for (const photo of draft.photos) {
      options.onProgress?.(photo.index, draft.photos.length, `analysing ${photo.name}`);
      const outDir = join(dir, 'vision', String(photo.index));
      await mkdir(outDir, { recursive: true });
      const result = await deps.vision.photoToObjects({
        imagePath: join(dir, photo.file),
        outDir,
        calibration: draft.calibration,
        categoriesPath: deps.categoriesPath,
        mode: draft.mode,
        ...(draft.photos.length > 1 && draft.mode === 'multi' ? {} : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      photo.mmPerPx = result.calibration?.mm_per_px ?? null;
      photo.calibrationMethod = result.calibration?.method ?? null;
      if (result.overlay?.segmentation)
        photo.overlay = `vision/${photo.index}/${result.overlay.segmentation}`;
      const sorted = [...result.objects].sort((a, b) => (b.areaPx ?? 0) - (a.areaPx ?? 0));
      const objects = draft.mode === 'single' ? sorted.slice(0, 1) : result.objects;
      for (const o of objects) {
        const obj = newObject(photo.index, o, `${photo.index}:${o.id}`);
        obj.suggestions = await suggestionsFor(deps, outDir, o, embeddings);
        obj.classId = obj.suggestions[0]?.classId ?? null;
        draft.objects.push(obj);
      }
    }
    if (draft.mode === 'single' && draft.objects.length > 1)
      groupInPlace(
        draft,
        draft.objects.map((o) => o.key),
      );
    for (const obj of draft.objects) {
      if (obj.status === 'discarded') continue;
      await refitObject(deps, draft, obj);
    }
    draft.state = 'ready';
  } catch (error) {
    draft.state = 'failed';
    draft.error = error instanceof Error ? error.message : String(error);
    await deps.drafts.save(draft);
    throw error;
  }
  await deps.drafts.save(draft);
  return draft;
}

// --- review ---------------------------------------------------------------------------------------------------

function find(draft: Draft, key: string): DraftObject {
  const o = draft.objects.find((x) => x.key === key);
  if (!o) throw new DraftError('not_found', `no object ${key} in draft ${draft.id}`);
  return o;
}

export async function patchDraftObject(
  deps: DraftDeps,
  draftId: string,
  key: string,
  patch: DraftObjectPatch,
): Promise<Draft> {
  const draft = await deps.drafts.get(draftId);
  const obj = find(draft, key);
  if (obj.status === 'added') throw new DraftError('conflict', `${key} is already in the library`);
  if (patch.name) obj.name = { ...obj.name, ...patch.name };
  if (patch.status) obj.status = patch.status;
  let refit = false;
  if (patch.classId !== undefined) {
    if (patch.classId !== null && !hasToolClass(patch.classId))
      throw new DraftError('invalid', `unknown class ${patch.classId}`);
    obj.classId = patch.classId;
    obj.classOverridden = true;
    refit = true;
  }
  if (patch.dimensionsMm) {
    obj.userDimensions = { ...obj.userDimensions, ...patch.dimensionsMm };
    refit = true;
  }
  if (refit) await refitObject(deps, draft, obj);
  await deps.drafts.save(draft);
  return draft;
}

/** Same tool in several photos: the most confident observation is the primary, the rest are kept as extra sources. */
function groupInPlace(draft: Draft, keys: readonly string[]): DraftObject {
  const members = keys.map((k) => find(draft, k));
  const score = (o: DraftObject): number =>
    (o.observation ? 1 : 0) +
    (o.observation?.profile ? o.observation.profile.lengthMm / 1e6 : 0) +
    (o.suggestions[0]?.score ?? 0);
  const primary = members.reduce((a, b) => (score(b) > score(a) ? b : a));
  for (const m of members) {
    if (m === primary) continue;
    primary.alsoSeenIn.push(m.key, ...m.alsoSeenIn);
    primary.suggestions = mergeSuggestions(primary.suggestions, m.suggestions);
    m.status = 'discarded';
    m.preview = null;
  }
  primary.classId = primary.classOverridden
    ? primary.classId
    : (primary.suggestions[0]?.classId ?? null);
  return primary;
}

function mergeSuggestions(
  a: DraftObject['suggestions'],
  b: DraftObject['suggestions'],
): DraftObject['suggestions'] {
  const sum = new Map<string, number>();
  for (const s of [...a, ...b]) sum.set(s.classId, (sum.get(s.classId) ?? 0) + s.score);
  const total = [...sum.values()].reduce((x, y) => x + y, 0) || 1;
  return [...sum.entries()]
    .map(([classId, score]) => ({ classId, score: score / total }))
    .sort((x, y) => y.score - x.score)
    .slice(0, 5);
}

export async function groupDraftObjects(
  deps: DraftDeps,
  draftId: string,
  keys: readonly string[],
): Promise<Draft> {
  if (keys.length < 2) throw new DraftError('invalid', 'group needs at least two objects');
  const draft = await deps.drafts.get(draftId);
  const primary = groupInPlace(draft, keys);
  await refitObject(deps, draft, primary);
  await deps.drafts.save(draft);
  return draft;
}

async function adoptEdited(
  deps: DraftDeps,
  draft: Draft,
  photoIndex: number,
  edited: SidecarObject,
): Promise<DraftObject> {
  const outDir = join(deps.drafts.dir(draft.id), 'vision', String(photoIndex));
  const obj = newObject(photoIndex, edited, `${photoIndex}:${edited.id}`);
  obj.suggestions = await suggestionsFor(deps, outDir, edited, new Map());
  obj.classId = obj.suggestions[0]?.classId ?? null;
  await refitObject(deps, draft, obj);
  return obj;
}

/** Parts of one tool segmented apart (hammer head and handle): the sidecar re-profiles the union mask. */
export async function mergeDraftObjects(
  deps: DraftDeps,
  draftId: string,
  keys: readonly string[],
  signal?: AbortSignal,
): Promise<Draft> {
  const draft = await deps.drafts.get(draftId);
  const members = keys.map((k) => find(draft, k));
  const photo = members[0]?.photo;
  if (photo === undefined || members.length < 2 || members.some((m) => m.photo !== photo)) {
    throw new DraftError('invalid', 'merge needs two or more objects of the same photo');
  }
  const outDir = join(deps.drafts.dir(draftId), 'vision', String(photo));
  const merged = await deps.vision.mergeObjects(
    outDir,
    members.map((m) => m.objectId),
    signal,
  );
  for (const m of members) {
    m.status = 'discarded';
    m.preview = null;
  }
  draft.objects.push(await adoptEdited(deps, draft, photo, merged));
  await deps.drafts.save(draft);
  return draft;
}

export async function splitDraftObject(
  deps: DraftDeps,
  draftId: string,
  key: string,
  how: { linePx: [[number, number], [number, number]] } | { n: number },
  signal?: AbortSignal,
): Promise<Draft> {
  const draft = await deps.drafts.get(draftId);
  const obj = find(draft, key);
  const outDir = join(deps.drafts.dir(draftId), 'vision', String(obj.photo));
  const parts = await deps.vision.splitObject(outDir, obj.objectId, how, signal);
  obj.status = 'discarded';
  obj.preview = null;
  for (const p of parts) draft.objects.push(await adoptEdited(deps, draft, obj.photo, p));
  await deps.drafts.save(draft);
  return draft;
}

// --- commit ---------------------------------------------------------------------------------------------------

export interface CommitResult {
  tools: ToolSummary[];
  skipped: { key: string; reason: string }[];
}

export async function commitDraft(
  deps: DraftDeps,
  draftId: string,
  keys?: readonly string[],
  actorNow = new Date(),
): Promise<CommitResult> {
  const draft = await deps.drafts.get(draftId);
  const dir = deps.drafts.dir(draftId);
  const chosen = draft.objects.filter((o) =>
    keys ? keys.includes(o.key) : o.status === 'accepted',
  );
  const result: CommitResult = { tools: [], skipped: [] };
  for (const obj of chosen) {
    if (obj.status === 'added') {
      result.skipped.push({ key: obj.key, reason: 'already added' });
      continue;
    }
    if (obj.status === 'discarded' || !obj.observation) {
      result.skipped.push({
        key: obj.key,
        reason: obj.observation
          ? 'discarded'
          : 'no scale: calibrate the photo or enter a real dimension first',
      });
      continue;
    }
    const fitted = await refitObject(deps, draft, obj);
    if (!fitted) continue;
    const now = actorNow.toISOString();
    const clsName = fitted.classId
      ? getToolClass(fitted.classId).name
      : { en: 'Custom tool', ru: 'Свой инструмент' };
    const name = {
      en: obj.name.en ?? clsName.en,
      ru: obj.name.ru ?? clsName.ru,
    };
    const id = await deps.tools.freeId(obj.name.en ?? obj.name.ru ?? fitted.classId ?? 'tool');
    const sources: { file: string; objectId: string }[] = [];
    const sourceBytes: { name: string; bytes: Uint8Array }[] = [];
    for (const [label, rel] of [
      ['crop', obj.images.crop],
      ['cutout', obj.images.cutout],
      ['mask', obj.images.mask],
    ] as const) {
      if (!rel) continue;
      const bytes = await readFile(join(dir, rel)).catch(() => null);
      if (!bytes) continue;
      const file = `${label}-${obj.key.replace(/[^A-Za-z0-9]/g, '-')}${extname(rel) || '.png'}`;
      sourceBytes.push({ name: file, bytes: new Uint8Array(bytes) });
      sources.push({ file, objectId: obj.key });
    }
    const photos = new Set([obj.photo, ...obj.alsoSeenIn.map((k) => Number(k.split(':')[0]))]);
    const photoLinks: { photo: Draft['photos'][number] }[] = [];
    for (const p of draft.photos) if (photos.has(p.index)) photoLinks.push({ photo: p });
    const tool: Omit<CustomTool, 'model'> = {
      version: 1,
      id,
      name,
      createdAt: now,
      updatedAt: now,
      classId: fitted.classId,
      classCandidates: obj.suggestions.slice(0, 5),
      params: fitted.params,
      profile: fitted.profile,
      colors: obj.observation.colors,
      partColors: fitted.partColors,
      dimensionsMm: fitted.dimensionsMm,
      fit: fitted.fit,
      sources: [
        ...sources,
        ...photoLinks.map(({ photo }) => ({
          file: `photo-${photo.sha256.slice(0, 12)}${extname(photo.file)}`,
          sha256: photo.sha256,
        })),
      ],
    };
    const saved = await deps.tools.save(tool, fitted, sourceBytes);
    for (const { photo } of photoLinks) {
      const target = join(
        deps.tools.root,
        id,
        'source',
        `photo-${photo.sha256.slice(0, 12)}${extname(photo.file)}`,
      );
      // hard link keeps one copy of a large photo shared by every tool cut from it; fall back to a copy
      await link(join(dir, photo.file), target).catch(() =>
        copyFile(join(dir, photo.file), target),
      );
    }
    obj.status = 'added';
    obj.toolId = saved.id;
    result.tools.push({
      id: saved.id,
      name: saved.name,
      classId: saved.classId,
      dimensionsMm: saved.dimensionsMm,
      confidence: saved.fit.confidence,
      createdAt: saved.createdAt,
      updatedAt: saved.updatedAt,
      triangles: saved.model.triangles,
    });
  }
  await deps.drafts.save(draft);
  return result;
}

export { PHOTO_EXTENSIONS };

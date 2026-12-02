import { describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeMesh } from '../mesh.ts';
import { generate, presetValues } from '../registry.ts';
import '../classes/index.ts';
import { ToolStore } from '../node/store.ts';
import { fitClassToProfile } from './fit.ts';
import { fitObject, observeModel } from './create.ts';
import { applyPatch } from './rebuild.ts';
import { CustomToolSchema, type CustomTool } from './schema.ts';

describe('profile fit', () => {
  test('recovers a screwdriver of a different size from its silhouette profile', () => {
    const truth = generate('screwdriver', presetValues('screwdriver', 'phillips-ergonomic'), 0);
    const obs = observeModel(truth);
    const fit = fitClassToProfile('screwdriver', obs);
    expect(fit.iou).toBeGreaterThan(0.85);
    expect(Math.abs(fit.lengthMm - obs.lengthMm) / obs.lengthMm).toBeLessThan(0.04);
    expect(fit.evals).toBeLessThan(300);
  });

  test('finds the flipped orientation when the wide end is the far end', () => {
    const truth = generate('screwdriver', {}, 0);
    const obs = observeModel(truth);
    const reversed = {
      ...obs,
      stations: [...obs.stations]
        .reverse()
        .map((s, i) => ({ ...s, t: (i + 0.5) / obs.stations.length })),
    };
    const fit = fitClassToProfile('screwdriver', reversed);
    expect(fit.flipped).toBe(true);
    expect(fit.iou).toBeGreaterThan(0.85);
  });
});

describe('fitObject', () => {
  test('takes the suggested class, maps photo colours onto parts and builds both LODs watertight', () => {
    const truth = generate('screwdriver', presetValues('screwdriver', 'torx-cushion'), 0);
    const fitted = fitObject({
      profile: observeModel(truth),
      colors: [
        { t0: 0, t1: 0.5, hex: '#2455a8', weight: 0.6 },
        { t0: 0.5, t1: 1, hex: '#b9bcc1', weight: 0.4 },
      ],
      candidates: [
        { classId: 'screwdriver', score: 0.7 },
        { classId: 'screwdriver', score: 0.1 },
      ],
      dimensionSource: 'photo',
    });
    expect(fitted.classId).toBe('screwdriver');
    expect(fitted.fit.method).toBe('class-profile');
    const handle = fitted.model.parts.find((p) => p.name === 'handle');
    expect(handle?.material.color).toBe('#2455a8');
    for (const m of [fitted.model, fitted.modelLod1]) {
      for (const p of m.parts) expect(analyzeMesh(p.mesh).watertight).toBe(true);
    }
    expect(fitted.modelLod1.triangles).toBeLessThan(fitted.model.triangles);
  });

  test('falls back to a generic loft when no class fits, one part per colour segment', () => {
    const profile = {
      lengthMm: 120,
      stations: Array.from({ length: 12 }, (_, i) => {
        const t = (i + 0.5) / 12;
        const w = 18 + 10 * Math.sin(t * Math.PI);
        return { t, lo: -w / 2, hi: w / 2 };
      }),
    };
    const fitted = fitObject(
      {
        profile,
        colors: [
          { t0: 0, t1: 0.4, hex: '#c8262b', weight: 0.5 },
          { t0: 0.4, t1: 1, hex: '#1b1c1e', weight: 0.5 },
        ],
        candidates: [],
        dimensionSource: 'photo',
        profileKind: 'lathe_profile',
      },
      {},
    );
    expect(fitted.classId).toBeNull();
    expect(fitted.model.parts.length).toBe(2);
    for (const p of fitted.model.parts) expect(analyzeMesh(p.mesh).watertight).toBe(true);
    expect(fitted.dimensionsMm.length).toBeCloseTo(120, 0);
  });

  test('user dimensions rescale the fit', () => {
    const truth = generate('screwdriver', {}, 0);
    const fitted = fitObject({
      profile: observeModel(truth),
      colors: [],
      candidates: [{ classId: 'screwdriver', score: 0.9 }],
      dimensionsMm: { length: 150 },
      dimensionSource: 'user',
    });
    expect(fitted.dimensionsMm.length).toBeGreaterThan(140);
    expect(fitted.dimensionsMm.length).toBeLessThan(160);
  });
});

describe('tool store', () => {
  test('saves, lists, patches and trashes a tool', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hsw-tools-'));
    try {
      const store = new ToolStore(root);
      const truth = generate('screwdriver', {}, 0);
      const fitted = fitObject({
        profile: observeModel(truth),
        colors: [{ t0: 0, t1: 1, hex: '#c8262b', weight: 1 }],
        candidates: [{ classId: 'screwdriver', score: 0.8 }],
        dimensionSource: 'photo',
      });
      const now = new Date().toISOString();
      const id = await store.freeId('My screwdriver');
      const saved = await store.save(
        {
          version: 1,
          id,
          name: { en: 'My screwdriver' },
          createdAt: now,
          updatedAt: now,
          classId: fitted.classId,
          classCandidates: [{ classId: 'screwdriver', score: 0.8 }],
          params: fitted.params,
          profile: fitted.profile,
          colors: [{ t0: 0, t1: 1, hex: '#c8262b', weight: 1 }],
          partColors: fitted.partColors,
          dimensionsMm: fitted.dimensionsMm,
          fit: fitted.fit,
          sources: [{ file: 'photo.jpg' }],
        },
        fitted,
        [{ name: 'photo.jpg', bytes: new Uint8Array([1, 2, 3]) }],
      );
      expect(CustomToolSchema.safeParse(saved).success).toBe(true);
      expect((await readdir(join(root, id))).sort()).toEqual([
        'model-lod1.glb',
        'model.glb',
        'source',
        'thumb.webp',
        'tool.json',
      ]);
      expect((await store.list()).map((t) => t.id)).toEqual([id]);
      const patched = applyPatch(saved as CustomTool, {
        name: { ru: 'Моя отвёртка' },
        partColors: { handle: '#2455a8' },
      });
      expect(patched.tool.name).toEqual({ en: 'My screwdriver', ru: 'Моя отвёртка' });
      expect(patched.model.parts.find((p) => p.name === 'handle')?.material.color).toBe('#2455a8');
      await store.remove(id);
      expect(await store.list()).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

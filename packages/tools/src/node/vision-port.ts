/**
 * Port to the vision sidecar (`services/vision`, loopback FastAPI). The tool import never re-implements
 * segmentation, profile fitting or colour sampling: it consumes the `photo_to_objects` result (docs/vision.md)
 * and the object edit ops (merge / split / reprofile / add).
 */
import { z } from 'zod';
import type { CalibrationInput } from '../custom/draft.ts';

const Opt = <T extends z.ZodType>(t: T) => t.nullish();

export const SidecarObjectSchema = z.looseObject({
  id: z.number().int(),
  areaPx: z.number().optional(),
  bboxXywh: z.array(z.number()).length(4).optional(),
  mask: z.string().optional(),
  crop: Opt(z.looseObject({ path: z.string() })),
  cutout: Opt(z.string()),
  cropOriented: Opt(z.string()),
  cutoutOriented: Opt(z.string()),
  axis: Opt(z.looseObject({ deg: z.number() })),
  profile: Opt(
    z.looseObject({
      kind: z.string().optional(),
      length_mm: z.number(),
      max_width_mm: z.number().optional(),
      stations: z.array(z.looseObject({ t: z.number(), lo_mm: z.number(), hi_mm: z.number() })),
      iou_recon: z.number().optional(),
    }),
  ),
  mmPerPx: Opt(z.number()),
  class: Opt(
    z.looseObject({
      toolClass: Opt(z.string()),
      prob: z.number().optional(),
      topk: z
        .array(
          z.looseObject({
            toolClass: Opt(z.string()),
            label: z.string().optional(),
            score: z.number(),
          }),
        )
        .optional(),
    }),
  ),
  dimensionsMm: Opt(
    z.looseObject({
      length: z.number(),
      width: z.number(),
      thickness: z.number(),
    }),
  ),
  colours: Opt(
    z.looseObject({
      parts: z.array(
        z.looseObject({
          t0: z.number(),
          t1: z.number(),
          hex: z.string(),
          area_frac: z.number().optional(),
          role_guess: Opt(z.string()),
        }),
      ),
    }),
  ),
  embedding: Opt(z.looseObject({ file: z.string(), row: z.number().int(), dim: z.number().int() })),
  confidence: z.number().optional(),
  status: z.string().optional(),
});
export type SidecarObject = z.infer<typeof SidecarObjectSchema>;

export const SidecarResultSchema = z.looseObject({
  status: z.string(),
  outDir: z.string().optional(),
  calibration: Opt(
    z.looseObject({ method: z.string().optional(), mm_per_px: z.number().optional() }),
  ),
  overlay: Opt(z.looseObject({ segmentation: Opt(z.string()) })),
  objects: z.array(SidecarObjectSchema),
});
export type SidecarResult = z.infer<typeof SidecarResultSchema>;

export interface PhotoObjectsRequest {
  imagePath: string;
  outDir: string;
  calibration: CalibrationInput | null;
  /** Path of the class vocabulary (`classes.json`, [{ id, prompts }]). */
  categoriesPath: string;
  /** `single`: one dominant object per photo (fast u2net path). */
  mode: 'single' | 'multi';
  maxObjects?: number;
  extraPhotos?: readonly string[];
  signal?: AbortSignal;
  onEvent?: (event: { event: string; [key: string]: unknown }) => void;
}

export interface VisionPort {
  photoToObjects(request: PhotoObjectsRequest): Promise<SidecarResult>;
  /** Object edit ops on an existing result directory (docs/vision.md "objects_edit"). */
  mergeObjects(
    outDir: string,
    ids: readonly number[],
    signal?: AbortSignal,
  ): Promise<SidecarObject>;
  splitObject(
    outDir: string,
    id: number,
    how: { linePx: [[number, number], [number, number]] } | { n: number },
    signal?: AbortSignal,
  ): Promise<SidecarObject[]>;
  reprofileObject(
    outDir: string,
    id: number,
    fixedDims: { length?: number; width?: number; thickness?: number },
    signal?: AbortSignal,
  ): Promise<SidecarObject>;
}

export class VisionUnavailableError extends Error {
  readonly fix = 'start the vision sidecar (hsw-editor vision start) and check HSW_VISION_URL';
  constructor(message: string) {
    super(message);
    this.name = 'VisionUnavailableError';
  }
}

export class VisionRequestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'VisionRequestError';
    this.code = code;
  }
}

function calibrateBody(c: CalibrationInput | null): Record<string, unknown> {
  if (!c) return {};
  if (c.mmPerPx) return { mode: 'manual', mm_per_px: c.mmPerPx };
  if (c.pointsPx && c.distanceMm) {
    return { mode: 'two-point', points_px: c.pointsPx, distance_mm: c.distanceMm };
  }
  return {};
}

export class HttpVisionPort implements VisionPort {
  private readonly base: string;

  constructor(baseUrl: string) {
    this.base = baseUrl.replace(/\/+$/, '');
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      };
      return await fetch(`${this.base}${path}`, init);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new VisionUnavailableError(
        `vision sidecar not reachable at ${this.base}: ${String(error)}`,
      );
    }
  }

  /** NDJSON stream: `stage|progress|object|...` events then one `result` or `error`. */
  private async stream(
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    onEvent: PhotoObjectsRequest['onEvent'],
  ): Promise<unknown> {
    const res = await this.post(path, body, signal);
    if (!res.body)
      throw new VisionRequestError('bad_response', 'empty response from the vision sidecar');
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let result: unknown;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf('\n');
        if (!line) continue;
        const event = JSON.parse(line) as {
          event: string;
          result?: unknown;
          error?: { code?: string; message?: string; fix?: string };
        };
        if (event.event === 'result') result = event.result;
        else if (event.event === 'error') {
          const err = event.error ?? {};
          throw new VisionRequestError(
            err.code ?? 'vision_error',
            `${err.message ?? 'vision error'}${err.fix ? ` (${err.fix})` : ''}`,
          );
        } else onEvent?.(event);
      }
    }
    if (result === undefined) {
      if (!res.ok)
        throw new VisionRequestError(`http_${res.status}`, `vision sidecar answered ${res.status}`);
      throw new VisionRequestError('bad_response', 'vision stream ended without a result');
    }
    return result;
  }

  async photoToObjects(req: PhotoObjectsRequest): Promise<SidecarResult> {
    const body = {
      image_path: req.imagePath,
      out_dir: req.outDir,
      calibrate: calibrateBody(req.calibration),
      categories: req.categoriesPath,
      segment: req.mode === 'single' ? { method: 'u2net', fill: 'none' } : {},
      max_objects: req.mode === 'single' ? 1 : (req.maxObjects ?? 60),
      topk: 5,
      colours: true,
      ...(req.extraPhotos?.length ? { extra_photos: req.extraPhotos } : {}),
    };
    const raw = await this.stream('/photo-to-objects', body, req.signal, req.onEvent);
    return SidecarResultSchema.parse(raw);
  }

  private async edit(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const res = await this.post(path, body, signal);
    const json = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    if (!res.ok) {
      throw new VisionRequestError(
        json?.error?.code ?? `http_${res.status}`,
        json?.error?.message ?? `vision sidecar answered ${res.status}`,
      );
    }
    return json;
  }

  async mergeObjects(
    outDir: string,
    ids: readonly number[],
    signal?: AbortSignal,
  ): Promise<SidecarObject> {
    const json = (await this.edit('/objects/merge', { out_dir: outDir, ids }, signal)) as {
      object: unknown;
    };
    return SidecarObjectSchema.parse(json.object);
  }

  async splitObject(
    outDir: string,
    id: number,
    how: { linePx: [[number, number], [number, number]] } | { n: number },
    signal?: AbortSignal,
  ): Promise<SidecarObject[]> {
    const body =
      'linePx' in how
        ? { out_dir: outDir, id, line_px: how.linePx }
        : { out_dir: outDir, id, n: how.n };
    const json = (await this.edit('/objects/split', body, signal)) as { objects: unknown[] };
    return json.objects.map((o) => SidecarObjectSchema.parse(o));
  }

  async reprofileObject(
    outDir: string,
    id: number,
    fixedDims: { length?: number; width?: number; thickness?: number },
    signal?: AbortSignal,
  ): Promise<SidecarObject> {
    const json = (await this.edit(
      '/objects/reprofile',
      { out_dir: outDir, id, fixed_dims: fixedDims },
      signal,
    )) as { object: unknown };
    return SidecarObjectSchema.parse(json.object);
  }
}

/**
 * `/api/tools/*`: built-in tool classes (parametric generators), the user tool library and the photo
 * import drafts. The `tools.analyze` job (registered in `./module.ts`) runs the sidecar on a draft; everything
 * else is synchronous. Error bodies follow docs/api.md: `{ error: { code, message, details? } }`.
 */
import {
  type AnyToolClass,
  CustomToolPatchSchema,
  DraftObjectPatchSchema,
  CalibrationInputSchema,
  FAMILY_LABELS,
  type ParamValue,
  exportGlb,
  generate,
  getToolClass,
  hasToolClass,
  listToolClasses,
  presetValues,
} from '@hsw-editor/tools';
import {
  DraftError,
  ToolStoreError,
  applyPatch,
  commitDraft,
  groupDraftObjects,
  mergeDraftObjects,
  patchDraftObject,
  splitDraftObject,
  type DraftDeps,
} from '@hsw-editor/tools/node';
import { z, ZodError } from 'zod';

const MAX_PHOTO_BYTES = 40 * 1024 * 1024;
const MAX_PHOTOS = 20;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

function fail(status: number, code: string, message: string, details?: unknown): Response {
  return json({ error: { code, message, ...(details === undefined ? {} : { details }) } }, status);
}

function fileResponse(path: string, mime: string, immutable: boolean): Response {
  const file = Bun.file(path);
  return new Response(file, {
    headers: {
      'content-type': mime,
      'cache-control': immutable ? 'private, max-age=31536000, immutable' : 'no-cache',
    },
  });
}

const BuiltinQuery = z.object({
  lod: z.enum(['0', '1']).default('0'),
  preset: z.string().optional(),
  p: z.string().optional(),
});

function classValues(
  cls: AnyToolClass,
  q: z.infer<typeof BuiltinQuery>,
): Record<string, ParamValue> {
  const base = q.preset ? presetValues(cls.id, q.preset) : {};
  if (!q.p) return base;
  const parsed = z.record(z.string(), z.union([z.number(), z.string()])).safeParse(JSON.parse(q.p));
  if (!parsed.success)
    throw new DraftError('invalid', 'p must be a JSON object of parameter values');
  return { ...base, ...parsed.data };
}

function describeClass(cls: AnyToolClass): Record<string, unknown> {
  return {
    id: cls.id,
    family: cls.family,
    familyLabel: FAMILY_LABELS[cls.family],
    name: cls.name,
    bankClass: cls.bankClass,
    keywords: cls.keywords,
    schema: cls.schema,
    presets: cls.presets,
  };
}

function errorToResponse(error: unknown): Response {
  if (error instanceof ZodError) {
    return fail(
      400,
      'invalid_body',
      'request does not match the schema',
      error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    );
  }
  if (error instanceof SyntaxError) return fail(400, 'invalid_json', 'body is not valid JSON');
  if (error instanceof DraftError) {
    const status = { not_found: 404, invalid: 400, conflict: 409, unsupported_media: 415 }[
      error.code
    ];
    return fail(status, error.code === 'not_found' ? 'draft_not_found' : error.code, error.message);
  }
  if (error instanceof ToolStoreError) {
    const status = { not_found: 404, exists: 409, invalid_id: 400, corrupt: 500 }[error.code];
    return fail(status, error.code === 'not_found' ? 'tool_not_found' : error.code, error.message);
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'VisionUnavailableError' || name === 'VisionRequestError') {
    return fail(502, 'vision_unavailable', error instanceof Error ? error.message : String(error));
  }
  throw error;
}

export type ToolsRoutes = (request: Request) => Promise<Response | null>;

/** `getDeps` resolves the stores lazily (the data dir may be configured after import). */
export function createToolsRoutes(getDeps: () => Promise<DraftDeps>): ToolsRoutes {
  return async (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== '/api/tools' && !path.startsWith('/api/tools/')) return null;
    try {
      return await route(request, url, path, await getDeps());
    } catch (error) {
      return errorToResponse(error);
    }
  };
}

async function readJson(request: Request): Promise<unknown> {
  return request.json();
}

async function route(request: Request, url: URL, path: string, deps: DraftDeps): Promise<Response> {
  const method = request.method;
  const parts = path.split('/').filter(Boolean).slice(2).map(decodeURIComponent);
  const [a, b, c, d] = parts;

  // --- built-in classes
  if (a === 'classes') {
    if (b === undefined) {
      if (method !== 'GET') return fail(405, 'method_not_allowed', 'GET only');
      return json({ classes: listToolClasses().map(describeClass) });
    }
    if (!hasToolClass(b)) return fail(404, 'class_not_found', `no tool class ${b}`);
    const cls = getToolClass(b);
    if (c === undefined) return json(describeClass(cls));
    const q = BuiltinQuery.parse(Object.fromEntries(url.searchParams));
    const model = generate(cls.id, classValues(cls, q), q.lod === '1' ? 1 : 0);
    if (c === 'model.glb') {
      const bytes = exportGlb(model);
      return new Response(bytes, {
        headers: { 'content-type': 'model/gltf-binary', 'cache-control': 'no-cache' },
      });
    }
    if (c === 'holding')
      return json({ params: model.params, holding: model.holding, bboxMm: model.bounds });
    return fail(404, 'not_found', 'unknown class resource');
  }

  // --- drafts
  if (a === 'drafts') return draftRoute(request, deps, method, b, c, d, parts.slice(3));

  // --- library
  if (a === undefined) {
    if (method === 'GET') return json({ tools: await deps.tools.list() });
    if (method === 'POST') return createManual(request, deps);
    return fail(405, 'method_not_allowed', 'GET or POST');
  }
  const id = a;
  if (b === undefined) {
    if (method === 'GET') return json({ tool: await deps.tools.get(id) });
    if (method === 'PATCH') {
      const patch = CustomToolPatchSchema.parse(await readJson(request));
      const tool = await deps.tools.get(id);
      const rebuilt = applyPatch(tool, patch);
      const saved = await deps.tools.save(rebuilt.tool, {
        model: rebuilt.model,
        modelLod1: rebuilt.modelLod1,
      });
      return json({ tool: saved });
    }
    if (method === 'DELETE') return json({ ok: true, trashedTo: await deps.tools.remove(id) });
    return fail(405, 'method_not_allowed', 'GET, PATCH or DELETE');
  }
  if (method !== 'GET') return fail(405, 'method_not_allowed', 'GET only');
  if (b === 'model.glb') return serve(await deps.tools.file(id, 'glb'));
  if (b === 'model-lod1.glb') return serve(await deps.tools.file(id, 'glbLod1'));
  if (b === 'thumb.webp') return serve(await deps.tools.file(id, 'thumb'));
  if (b === 'source' && c) {
    const file = await deps.tools.sourceFile(id, c);
    const exists = await Bun.file(file).exists();
    if (!exists) return fail(404, 'not_found', 'no such source file');
    return fileResponse(file, Bun.file(file).type || 'application/octet-stream', true);
  }
  return fail(404, 'not_found', 'unknown tool resource');
}

function serve(f: { path: string; mime: string }): Response {
  return fileResponse(f.path, f.mime, false);
}

const ManualToolBody = z.strictObject({
  classId: z.string(),
  params: z.record(z.string(), z.union([z.number(), z.string()])).default({}),
  name: z
    .strictObject({ en: z.string().max(120).optional(), ru: z.string().max(120).optional() })
    .default({}),
});

/** A built-in class with chosen parameters saved to the user library (no photo involved). */
async function createManual(request: Request, deps: DraftDeps): Promise<Response> {
  const body = ManualToolBody.parse(await readJson(request));
  if (!hasToolClass(body.classId))
    return fail(404, 'class_not_found', `no tool class ${body.classId}`);
  const cls = getToolClass(body.classId);
  const model = generate(cls.id, body.params, 0);
  const modelLod1 = generate(cls.id, body.params, 1);
  const now = new Date().toISOString();
  const id = await deps.tools.freeId(body.name.en ?? cls.id);
  const size = [
    model.bounds.max[0] - model.bounds.min[0],
    model.bounds.max[1] - model.bounds.min[1],
    model.bounds.max[2] - model.bounds.min[2],
  ] as const;
  const saved = await deps.tools.save(
    {
      version: 1,
      id,
      name: { en: body.name.en ?? cls.name.en, ru: body.name.ru ?? cls.name.ru },
      createdAt: now,
      updatedAt: now,
      classId: cls.id,
      classCandidates: [],
      params: model.params,
      profile: null,
      colors: [],
      partColors: {},
      dimensionsMm: { length: size[1], width: size[0], thickness: size[2], source: 'user' },
      fit: { method: 'manual', iou: 1, confidence: 1, view: 'front', flipped: false, zScale: 1 },
      sources: [],
    },
    { model, modelLod1 },
  );
  return json({ tool: saved }, 201);
}

async function draftRoute(
  request: Request,
  deps: DraftDeps,
  method: string,
  id: string | undefined,
  sub: string | undefined,
  sub2: string | undefined,
  rest: string[],
): Promise<Response> {
  if (id === undefined) {
    if (method === 'POST') return createDraft(request, deps);
    return fail(405, 'method_not_allowed', 'POST only');
  }
  if (sub === undefined) {
    if (method === 'GET') return json({ draft: await deps.drafts.get(id) });
    if (method === 'DELETE') {
      await deps.drafts.remove(id);
      return json({ ok: true });
    }
    return fail(405, 'method_not_allowed', 'GET or DELETE');
  }
  if (sub === 'files' && method === 'GET') {
    const relative = rest.join('/');
    const file = await deps.drafts.file(id, relative);
    return fileResponse(file, Bun.file(file).type || 'application/octet-stream', false);
  }
  if (sub === 'objects' && sub2 !== undefined && method === 'PATCH') {
    const patch = DraftObjectPatchSchema.parse(await readJson(request));
    return json({ draft: await patchDraftObject(deps, id, sub2, patch) });
  }
  if (method !== 'POST') return fail(405, 'method_not_allowed', 'POST only');
  const keys = z.strictObject({ keys: z.array(z.string()).min(2).max(40) });
  if (sub === 'group')
    return json({
      draft: await groupDraftObjects(deps, id, keys.parse(await readJson(request)).keys),
    });
  if (sub === 'merge')
    return json({
      draft: await mergeDraftObjects(deps, id, keys.parse(await readJson(request)).keys),
    });
  if (sub === 'split') {
    const body = z
      .union([
        z.strictObject({ key: z.string(), n: z.number().int().min(2).max(4) }),
        z.strictObject({
          key: z.string(),
          linePx: z.tuple([z.tuple([z.number(), z.number()]), z.tuple([z.number(), z.number()])]),
        }),
      ])
      .parse(await readJson(request));
    const how = 'n' in body ? { n: body.n } : { linePx: body.linePx };
    return json({ draft: await splitDraftObject(deps, id, body.key, how) });
  }
  if (sub === 'commit') {
    const body = z
      .strictObject({ keys: z.array(z.string()).max(200).optional() })
      .parse(await readJson(request).catch(() => ({})));
    const result = await commitDraft(deps, id, body.keys);
    return json({ ...result, draft: await deps.drafts.get(id) }, 201);
  }
  return fail(404, 'not_found', 'unknown draft resource');
}

async function createDraft(request: Request, deps: DraftDeps): Promise<Response> {
  if (!(request.headers.get('content-type') ?? '').startsWith('multipart/form-data')) {
    return fail(415, 'unsupported_media_type', 'expected multipart/form-data with photo fields');
  }
  const form = await request.formData();
  const photos: { name: string; bytes: Uint8Array }[] = [];
  for (const value of form.getAll('photo')) {
    if (typeof value === 'string') continue;
    if (value.size > MAX_PHOTO_BYTES)
      return fail(413, 'payload_too_large', `${value.name}: photos are limited to 40 MB`);
    photos.push({ name: value.name, bytes: new Uint8Array(await value.arrayBuffer()) });
  }
  if (photos.length === 0)
    return fail(400, 'invalid_body', 'multipart field "photo" (one or more files) is required');
  if (photos.length > MAX_PHOTOS)
    return fail(400, 'invalid_body', `at most ${MAX_PHOTOS} photos per import`);
  const mode = form.get('mode') === 'single' ? 'single' : 'multi';
  const rawCalibration = form.get('calibration');
  const calibration =
    typeof rawCalibration === 'string' && rawCalibration.trim()
      ? CalibrationInputSchema.parse(JSON.parse(rawCalibration))
      : null;
  const draft = await deps.drafts.create({ mode, calibration, photos });
  return json({ draft }, 201);
}

/**
 * Server module for tools: mounts `/api/tools/*` and registers the `tools.analyze` job.
 *
 * Data: `<home>/tools/` (library + `.drafts/`), `<home>/tools-prototypes/` (recognition prototypes built by
 * `bun run tools:prototypes`; optional). The class vocabulary for the sidecar (`classes.json`) is written
 * next to the prototypes whenever the registered classes change.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recognitionCategories } from '@hsw-editor/tools';
import {
  DraftStore,
  HttpVisionPort,
  ToolStore,
  analyzeDraft,
  loadPrototypeIndex,
  type DraftDeps,
  type VisionPort,
} from '@hsw-editor/tools/node';
import { z } from 'zod';
import { loadConfig } from '../config.ts';
import { defaultJobRegistry, registerJob, type JobRegistry } from '../jobs.ts';
import type { ServerModule } from '../modules.ts';
import { createToolsRoutes } from './routes.ts';

export interface ToolsModuleOptions {
  /** Data directory root (`HSW_EDITOR_HOME`); resolved lazily from the environment by default. */
  home?: string;
  vision?: VisionPort;
  jobRegistry?: JobRegistry;
}

export const TOOLS_ANALYZE_JOB = 'tools.analyze';

async function writeCategories(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'classes.json');
  const next = `${JSON.stringify(recognitionCategories(), null, 1)}\n`;
  const current = await readFile(file, 'utf8').catch(() => '');
  if (current !== next) await writeFile(file, next);
  return file;
}

export function createToolsModule(options: ToolsModuleOptions = {}): ServerModule {
  let depsPromise: Promise<DraftDeps> | null = null;
  const getDeps = (): Promise<DraftDeps> => {
    depsPromise ??= (async () => {
      const home = options.home ?? loadConfig().home;
      const tools = new ToolStore(join(home, 'tools'));
      const drafts = new DraftStore(join(home, 'tools', '.drafts'));
      await mkdir(drafts.root, { recursive: true });
      const protoDir = join(home, 'tools-prototypes');
      const visionUrl = process.env['HSW_VISION_URL'] ?? 'http://127.0.0.1:8795';
      return {
        tools,
        drafts,
        vision: options.vision ?? new HttpVisionPort(visionUrl),
        index: await loadPrototypeIndex(protoDir),
        categoriesPath: await writeCategories(protoDir),
      };
    })();
    return depsPromise;
  };

  registerJob(
    {
      kind: TOOLS_ANALYZE_JOB,
      inputSchema: z.strictObject({ draftId: z.string() }),
      concurrency: 1,
      async run(input, ctx) {
        const deps = await getDeps();
        const draft = await analyzeDraft(deps, input.draftId, {
          signal: ctx.signal,
          onProgress: (done, total, message) => ctx.progress({ done, total, message }),
        });
        return {
          draftId: draft.id,
          state: draft.state,
          objects: draft.objects.length,
          needsScale: draft.objects.filter((o) => o.needsScale).length,
        };
      },
    },
    options.jobRegistry ?? defaultJobRegistry,
  );

  const routes = createToolsRoutes(getDeps);
  return {
    name: 'tools',
    handle: (request) => routes(request),
  };
}

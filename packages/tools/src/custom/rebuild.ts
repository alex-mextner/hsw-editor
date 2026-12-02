/**
 * Rebuild a stored custom tool, optionally with a user patch. Edits that only touch parameters, colours or
 * names rebuild from `tool.json` directly; real-dimension or class edits re-run the fit on the stored profile.
 */
import { sizeOf } from '../math.ts';
import { generate } from '../registry.ts';
import { type ToolModel } from '../model.ts';
import { recolorModel } from './colors.ts';
import { type FittedObject, fitObject } from './create.ts';
import { scaleMeshZ } from './transform.ts';
import type { CustomTool, CustomToolPatch, ObservedProfile } from './schema.ts';

export interface Rebuilt {
  /** Updated tool document without `model` (the caller writes the files and fills it in). */
  tool: Omit<CustomTool, 'model'>;
  model: ToolModel;
  modelLod1: ToolModel;
}

function stripModel(tool: CustomTool): Omit<CustomTool, 'model'> {
  const { model: _model, ...rest } = tool;
  return rest;
}

function build(tool: Omit<CustomTool, 'model'>, lod: 0 | 1): ToolModel {
  if (tool.classId === null) {
    throw new Error('generic tools are rebuilt by fitObject, not by class parameters');
  }
  let model = generate(tool.classId, tool.params, lod);
  if (tool.fit.zScale !== 1) model = scaleMeshZ(model, tool.fit.zScale);
  return Object.keys(tool.partColors).length > 0 ? recolorModel(model, tool.partColors) : model;
}

/** Parameters, colours and names only: no fit. */
function rebuildDirect(tool: Omit<CustomTool, 'model'>): Rebuilt {
  return { tool, model: build(tool, 0), modelLod1: build(tool, 1) };
}

function refit(tool: CustomTool, patch: CustomToolPatch): Rebuilt {
  const profile: ObservedProfile | null = tool.profile;
  if (!profile) throw new Error('this tool has no stored profile to refit');
  const dims = { ...patch.dimensionsMm };
  const fitted: FittedObject = fitObject(
    {
      profile,
      colors: tool.colors,
      candidates: tool.classCandidates,
      dimensionsMm: dims,
      dimensionSource: patch.dimensionsMm ? 'user' : tool.dimensionsMm.source,
    },
    {
      classId: patch.classId === undefined ? tool.classId : patch.classId,
      fixed: patch.params ?? {},
      start: tool.params,
      partColors: { ...tool.partColors, ...patch.partColors },
    },
  );
  const size = sizeOf(fitted.model.bounds);
  return {
    tool: {
      ...stripModel(tool),
      classId: fitted.classId,
      params: fitted.params,
      profile: fitted.profile,
      fit: fitted.fit,
      partColors: fitted.partColors,
      dimensionsMm: {
        length: size[1],
        width: size[0],
        thickness: size[2],
        source: patch.dimensionsMm ? 'user' : tool.dimensionsMm.source,
      },
    },
    model: fitted.model,
    modelLod1: fitted.modelLod1,
  };
}

export function applyPatch(tool: CustomTool, patch: CustomToolPatch): Rebuilt {
  const needsFit =
    patch.dimensionsMm !== undefined ||
    (patch.classId !== undefined && patch.classId !== tool.classId) ||
    tool.classId === null;
  const named: Omit<CustomTool, 'model'> = {
    ...stripModel(tool),
    name: { ...tool.name, ...patch.name },
    updatedAt: new Date().toISOString(),
    ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
  };
  if (needsFit && (tool.profile !== null || patch.classId !== undefined)) {
    const r = refit({ ...tool, name: named.name, updatedAt: named.updatedAt }, patch);
    return {
      ...r,
      tool: {
        ...r.tool,
        name: named.name,
        updatedAt: named.updatedAt,
        ...(named.notes !== undefined ? { notes: named.notes } : {}),
      },
    };
  }
  const direct: Omit<CustomTool, 'model'> = {
    ...named,
    params: { ...tool.params, ...patch.params },
    partColors: { ...tool.partColors, ...patch.partColors },
  };
  return rebuildDirect(direct);
}

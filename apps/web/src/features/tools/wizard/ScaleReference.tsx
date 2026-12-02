import { useState } from 'react';
import { Input } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs.tsx';
import { useI18n } from '@/i18n/index.ts';
import { CalibrationTwoPoint } from '@/widgets/CalibrationTwoPoint.tsx';
import { CalibrationViewer, type Marker } from '@/widgets/CalibrationViewer.tsx';
import {
  parseLength,
  toMillimetres,
  twoPointScale,
  type LengthUnit,
  type Point2,
} from '@/widgets/calibrationMath.ts';
import { AUTO_SCALE, type ScaleChoice } from './wizardModel.ts';
import { useImageSize } from './useImageSize.ts';

type Method = ScaleChoice['kind'];

const POINT_LABELS = ['A', 'B'] as const;

function isMethod(value: unknown): value is Method {
  return value === 'auto' || value === 'twoPoint' || value === 'mmPerPx';
}

interface ScaleReferenceProps {
  /** The chosen scale; null while the selected method is not complete yet (no points, no number). */
  readonly scale: ScaleChoice | null;
  readonly onChange: (scale: ScaleChoice | null) => void;
  /** Blob URL of the first photo: the two points are picked on it. */
  readonly photoUrl: string | null;
}

/**
 * The scale reference of the photos: the honeycomb grid (detected by the server), two points on the first photo
 * with their real distance, or a known mm per pixel. Dimensions of the tools come from this scale.
 */
export function ScaleReference({ scale, onChange, photoUrl }: ScaleReferenceProps) {
  const { t, locale } = useI18n();
  const image = useImageSize(photoUrl);
  const [method, setMethod] = useState<Method>(scale?.kind ?? 'auto');
  const [points, setPoints] = useState<readonly Point2[]>([]);
  const [distanceText, setDistanceText] = useState('');
  const [unit, setUnit] = useState<LengthUnit>('mm');
  const [mmPerPxText, setMmPerPxText] = useState('');
  const format = new Intl.NumberFormat(locale, { maximumSignificantDigits: 4 });

  const markers: readonly Marker[] = points.flatMap((point, index) => {
    const label = POINT_LABELS[index];
    return label === undefined ? [] : [{ point, label }];
  });

  const applyTwoPoint = (): void => {
    const [a, b] = points;
    const length = parseLength(distanceText);
    if (!a || !b || length === null) return;
    const mm = toMillimetres(length, unit);
    if (twoPointScale(a, b, mm).ok) {
      const choice: ScaleChoice = {
        kind: 'twoPoint',
        pointsPx: [[a[0], a[1]], [b[0], b[1]]],
        distanceMm: mm,
      };
      setApplied(choice);
      onChange(choice);
    }
  };
  const mmPerPx = parseLength(mmPerPxText);
  const [applied, setApplied] = useState<ScaleChoice | null>(scale?.kind === 'twoPoint' ? scale : null);

  return (
    <Tabs
      value={method}
      onValueChange={(value) => {
        if (!isMethod(value)) return;
        setMethod(value);
        if (value === 'auto') onChange(AUTO_SCALE);
        else if (value === 'mmPerPx') onChange(mmPerPx === null ? null : { kind: 'mmPerPx', mmPerPx });
        else onChange(applied);
      }}
      data-testid="scale-reference"
    >
      <TabsList>
        <TabsTrigger value="auto">{t('toolWizard.scale.auto')}</TabsTrigger>
        <TabsTrigger value="twoPoint">{t('toolWizard.scale.twoPoint')}</TabsTrigger>
        <TabsTrigger value="mmPerPx">{t('toolWizard.scale.mmPerPx')}</TabsTrigger>
      </TabsList>
      <TabsContent value="auto">
        <p className="text-xs text-muted-foreground">{t('toolWizard.scale.autoHint')}</p>
      </TabsContent>
      <TabsContent value="twoPoint">
        {photoUrl === null ? (
          <p className="text-xs text-muted-foreground">{t('toolWizard.scale.needPhoto')}</p>
        ) : (
          <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_16rem]">
            {image === null ? (
              <div className="h-56 animate-pulse rounded-md bg-muted" />
            ) : (
              <CalibrationViewer
                src={photoUrl}
                image={image}
                markers={markers}
                onPlace={(point) => setPoints(points.length >= 2 ? [point] : [...points, point])}
                onMove={(index, point) =>
                  setPoints(points.map((existing, i) => (i === index ? point : existing)))
                }
                className="h-56"
              />
            )}
            <CalibrationTwoPoint
              points={points}
              distanceText={distanceText}
              unit={unit}
              existing={undefined}
              onDistance={setDistanceText}
              onUnit={setUnit}
              onReset={() => setPoints([])}
              onApply={applyTwoPoint}
            />
          </div>
        )}
        {applied?.kind === 'twoPoint' ? (
          <p className="mt-2 text-xs text-ok" data-testid="scale-applied">
            {t('toolWizard.scale.applied', {
              value: format.format(
                applied.distanceMm /
                  Math.hypot(
                    applied.pointsPx[0][0] - applied.pointsPx[1][0],
                    applied.pointsPx[0][1] - applied.pointsPx[1][1],
                  ),
              ),
            })}
          </p>
        ) : null}
      </TabsContent>
      <TabsContent value="mmPerPx">
        <div className="grid max-w-xs gap-1.5">
          <Label htmlFor="tool-wizard-mmpx">{t('toolWizard.scale.mmPerPxLabel')}</Label>
          <Input
            id="tool-wizard-mmpx"
            inputMode="decimal"
            value={mmPerPxText}
            placeholder="0.25"
            aria-invalid={mmPerPxText.trim() !== '' && mmPerPx === null}
            onChange={(event) => {
              setMmPerPxText(event.target.value);
              const next = parseLength(event.target.value);
              onChange(next === null ? null : { kind: 'mmPerPx', mmPerPx: next });
            }}
          />
          <p className="text-xs text-muted-foreground">{t('toolWizard.scale.mmPerPxHint')}</p>
        </div>
      </TabsContent>
    </Tabs>
  );
}

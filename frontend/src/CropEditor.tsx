import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Crop, RotateCw } from 'lucide-react';
import { api, errorMessage, type Asset, type Node } from './api';

type RatioPreset = { id: string; label: string; ratio: number | null };

const RATIO_PRESETS: RatioPreset[] = [
  { id: 'free', label: '自由', ratio: null },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: '4:5', label: '4:5', ratio: 4 / 5 },
];

const MIN_BOX = 0.08;

export function CropEditor({
  asset,
  usageMode,
  models,
  defaultOpen = false,
  onNotify,
  onRun,
  onReload,
  onSelect,
}: {
  asset: Asset;
  usageMode: string;
  models: any[];
  defaultOpen?: boolean;
  onSelect: (id: string) => void;
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onRun: (nodes: Node[], ids: string[], cropIds?: string[]) => Promise<boolean>;
  onReload: () => void;
}) {
  const latest = asset.crops?.[asset.crops.length - 1];
  const [box, setBox] = useState<number[]>(latest?.box ?? [0.1, 0.1, 0.9, 0.9]);
  const [open, setOpen] = useState(defaultOpen);
  const [dirty, setDirty] = useState(false);
  const [ratioId, setRatioId] = useState<string>('free');
  const [portraitRatio, setPortraitRatio] = useState(false);
  const [cropScorer, setCropScorer] = useState(
    asset.assessments?.find((a) => a.task === 'aesthetic_score')?.model_id === 'aesthetic_predictor' ? 'aesthetic_predictor' : 'qrealign',
  );
  const [submitting, setSubmitting] = useState(false);
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; box: number[]; mode: string } | null>(null);

  useEffect(() => {
    setBox(latest?.box ?? [0.1, 0.1, 0.9, 0.9]);
    setDirty(false);
    setRatioId('free');
  }, [asset.id, latest?.id]);

  const imgAspect = asset.width / Math.max(1, asset.height);

  function applyAspectRatio(nextRatioId: string, portrait: boolean) {
    setRatioId(nextRatioId);
    setPortraitRatio(portrait);
    const preset = RATIO_PRESETS.find((p) => p.id === nextRatioId);
    if (!preset?.ratio) return;
    const targetAspect = portrait ? 1 / preset.ratio : preset.ratio;
    const cx = (box[0] + box[2]) / 2;
    const cy = (box[1] + box[3]) / 2;
    const curW = box[2] - box[0];
    const curH = box[3] - box[1];
    // targetAspect = (w * asset.width) / (h * asset.height) => w / h = targetAspect / imgAspect
    const normRatio = targetAspect / imgAspect;
    let w = curW;
    let h = w / normRatio;
    if (h > 1) {
      h = 1;
      w = h * normRatio;
    }
    if (w > 1) {
      w = 1;
      h = w / normRatio;
    }
    if (h > curH && curH * normRatio <= 1) {
      h = Math.min(1, curH);
      w = h * normRatio;
    }
    w = Math.max(MIN_BOX, Math.min(1, w));
    h = Math.max(MIN_BOX, Math.min(1, h));
    let x0 = Math.max(0, Math.min(1 - w, cx - w / 2));
    let y0 = Math.max(0, Math.min(1 - h, cy - h / 2));
    setBox([x0, y0, x0 + w, y0 + h]);
    setDirty(true);
  }

  const pointer = (event: React.PointerEvent, mode: string) => {
    event.preventDefault();
    event.stopPropagation();
    drag.current = { x: event.clientX, y: event.clientY, box: [...box], mode };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const endDrag = (event: React.PointerEvent) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    drag.current = null;
  };

  const move = (event: React.PointerEvent) => {
    if (!drag.current || !frame.current) return;
    const rect = frame.current.getBoundingClientRect();
    const dx = (event.clientX - drag.current.x) / rect.width;
    const dy = (event.clientY - drag.current.y) / rect.height;
    const b = drag.current.box;
    const next = [...b];
    if (drag.current.mode === 'move') {
      const x = Math.max(-b[0], Math.min(1 - b[2], dx));
      const y = Math.max(-b[1], Math.min(1 - b[3], dy));
      next[0] += x;
      next[2] += x;
      next[1] += y;
      next[3] += y;
    } else {
      const m = drag.current.mode;
      if (m.includes('w')) next[0] = Math.max(0, Math.min(b[2] - MIN_BOX, b[0] + dx));
      if (m.includes('e')) next[2] = Math.min(1, Math.max(b[0] + MIN_BOX, b[2] + dx));
      if (m.includes('n')) next[1] = Math.max(0, Math.min(b[3] - MIN_BOX, b[1] + dy));
      if (m.includes('s')) next[3] = Math.min(1, Math.max(b[1] + MIN_BOX, b[3] + dy));
      if (ratioId !== 'free') setRatioId('free');
    }
    setBox(next);
    setDirty(true);
  };

  const setCoordinate = (index: number, raw: string) => {
    if (raw.trim() === '') return;
    const value = Number(raw);
    if (!Number.isFinite(value)) return;
    const next = [...box];
    const bounded = Math.max(0, Math.min(1, value / 100));
    if (index === 0) next[0] = Math.min(bounded, next[2] - MIN_BOX);
    else if (index === 1) next[1] = Math.min(bounded, next[3] - MIN_BOX);
    else if (index === 2) next[2] = Math.max(bounded, next[0] + MIN_BOX);
    else next[3] = Math.max(bounded, next[1] + MIN_BOX);
    setBox(next);
    setRatioId('free');
    setDirty(true);
  };

  const scorerModel = models.find((m) => m.id === cropScorer);
  const canScoreCrop = usageMode !== 'external';
  const scorerReady = !scorerModel || (scorerModel.files_ready && !scorerModel.missing_packages?.length && !scorerModel.runtime_notes?.length);

  async function renderAndScore(score: boolean) {
    if (score) {
      if (!canScoreCrop) {
        onNotify('外部视觉Agent模式不启用本地评分模型；请先“只生成预览”或切换使用方式。', 'error');
        return;
      }
      if (scorerModel && !scorerReady) {
        const reasons = [...(scorerModel.missing ?? []), ...(scorerModel.missing_packages ?? []), ...(scorerModel.runtime_notes ?? [])].join('；');
        onNotify(`${scorerModel.label} 尚未就绪：${reasons}`, 'error');
        return;
      }
    }
    setSubmitting(true);
    try {
      const crop = await api('/crops', 'POST', { image_id: asset.id, box });
      const nodes: Node[] = [{ id: 'preview', type: 'crop_preview', inputs: { images: 'input.images', boxes: 'input.boxes' }, params: {} }];
      if (score) {
        nodes.push({
          id: 'score',
          type: cropScorer === 'aesthetic_predictor' ? 'crop_predictor_recheck' : 'crop_aesthetic_recheck',
          inputs: { images: 'preview.renditions' },
          params: { ...(cropScorer === 'qrealign' ? { size: 'mini' } : {}), compare_original: true },
        });
      }
      if (await onRun(nodes, [asset.id], [crop.id])) {
        setDirty(false);
        onReload();
      }
    } catch (e) {
      onNotify(errorMessage(e), 'error');
    } finally {
      setSubmitting(false);
    }
  }

  const pxW = Math.round((box[2] - box[0]) * asset.width);
  const pxH = Math.round((box[3] - box[1]) * asset.height);
  const coverage = (box[2] - box[0]) * (box[3] - box[1]) * 100;

  return (
    <section className="crop-editor">
      {!defaultOpen && (
        <button className="crop-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Crop size={16} />
          <b>手动调整裁剪框</b>
          <ChevronDown size={15} className={open ? 'chevron-rotated' : ''} />
        </button>
      )}
      {open && (
        <>
          <div className="crop-ratio-bar" role="group" aria-label="画幅比例预设">
            {RATIO_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={ratioId === p.id ? 'chip-btn active' : 'chip-btn'}
                onClick={() => applyAspectRatio(p.id, portraitRatio)}
              >
                {p.label}
              </button>
            ))}
            {ratioId !== 'free' && ratioId !== '1:1' && (
              <button
                type="button"
                className="chip-btn"
                title="切换横竖画幅"
                onClick={() => applyAspectRatio(ratioId, !portraitRatio)}
              >
                <RotateCw size={12} />
                {portraitRatio ? '竖幅' : '横幅'}
              </button>
            )}
          </div>
          <div ref={frame} className="crop-frame" style={{ aspectRatio: `${asset.width}/${asset.height}` }}>
            <img src={`/api/assets/${asset.id}/view`} alt="校正方向后的裁剪视图" />
            <div
              className="crop-box"
              style={{
                left: `${box[0] * 100}%`,
                top: `${box[1] * 100}%`,
                width: `${(box[2] - box[0]) * 100}%`,
                height: `${(box[3] - box[1]) * 100}%`,
              }}
              onPointerDown={(e) => pointer(e, 'move')}
              onPointerMove={move}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
            >
              <i className="third one" />
              <i className="third two" />
              <i className="third three" />
              <i className="third four" />
              {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                <button
                  type="button"
                  key={corner}
                  aria-label={`调整裁剪大小 ${corner}`}
                  className={`crop-handle ${corner}`}
                  onPointerDown={(e) => pointer(e, corner)}
                  onPointerMove={move}
                  onPointerUp={endDrag}
                  onPointerCancel={endDrag}
                />
              ))}
            </div>
          </div>
          <div className="crop-metrics tabular">
            <span>
              输出尺寸约 <b>{pxW} × {pxH} px</b>
            </span>
            <span>保留画面 {coverage.toFixed(1)}%</span>
          </div>
          <div className="crop-coordinates">
            {['左 %', '上 %', '右 %', '下 %'].map((label, index) => (
              <label key={label}>
                {label}
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  aria-label={`裁剪框${label}`}
                  value={Number((box[index] * 100).toFixed(1))}
                  onChange={(e) => setCoordinate(index, e.target.value)}
                />
              </label>
            ))}
          </div>
          <p className="crop-hint">
            {dirty ? '框已调整，旧候选评分不适用于当前框。' : '拖动框体移动、拖动四角调整大小，或选用画幅比例。拖动不会调用模型。'}
          </p>
          <label className="field-label">
            裁剪复评模型
            <select aria-label="裁剪复评模型" value={cropScorer} disabled={!canScoreCrop} onChange={(e) => setCropScorer(e.target.value)}>
              <option value="qrealign">Q-ReAlign Mini</option>
              <option value="aesthetic_predictor">Aesthetic Predictor V2.5</option>
            </select>
          </label>
          {!canScoreCrop && <p className="crop-hint">当前为外部Agent模式，仅支持生成裁剪预览；复评需切回本地或CPU精简模式。</p>}
          <div className="crop-buttons">
            <button className="secondary" disabled={submitting} onClick={() => renderAndScore(false)}>
              只生成预览
            </button>
            <button
              className="primary"
              disabled={submitting || !canScoreCrop}
              title={!canScoreCrop ? '外部Agent模式不启动本地模型' : undefined}
              onClick={() => renderAndScore(true)}
            >
              生成并重新评分
            </button>
          </div>
        </>
      )}
      {asset.crops
        ?.filter((c) => c.rendition_id)
        .map((c) => (
          <button className="rendition-link" key={c.id} onClick={() => onSelect(c.rendition_id)}>
            <img src={`/api/assets/${c.rendition_id}/image`} alt="实际裁剪候选" />
            <span>
              查看实际候选
              <small>查看候选评分与原图对比</small>
            </span>
            <ChevronRight size={15} />
          </button>
        ))}
    </section>
  );
}

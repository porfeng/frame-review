import { useEffect, useId, useRef, useState } from 'react';
import { LoaderCircle, Maximize2, X } from 'lucide-react';
import { lockModalScroll, type Asset } from './api';

type Box = { x: number; y: number; width: number; height: number };

const REGION_PRESETS = [512, 1024, 1536];

export function ReviewImageViewer({
  asset,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
}: {
  asset: Asset;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  const maxW = Math.min(2048, asset.width);
  const maxH = Math.min(2048, asset.height);
  const [edge, setEdge] = useState(1536);
  const [error, setError] = useState('');
  const [previewSize, setPreviewSize] = useState<number[] | null>(null);
  const [draft, setDraft] = useState<Box>({
    x: 0,
    y: 0,
    width: Math.min(1024, maxW),
    height: Math.min(1024, maxH),
  });
  const [applied, setApplied] = useState<Box | null>(null);
  const [dragBox, setDragBox] = useState<Box | null>(null);
  const [regionLoading, setRegionLoading] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; box: Box } | null>(null);
  const heading = useId();

  useEffect(() => {
    setDraft({ x: 0, y: 0, width: Math.min(1024, maxW), height: Math.min(1024, maxH) });
    setApplied(null);
    setDragBox(null);
    setError('');
  }, [asset.id, maxW, maxH]);

  useEffect(() => {
    if (open) {
      if (!dialog.current?.open) dialog.current?.showModal();
      return lockModalScroll();
    } else if (dialog.current?.open) {
      dialog.current.close();
    }
  }, [open]);

  useEffect(() => {
    setPreviewSize(null);
  }, [edge, asset.id]);

  function clampBox(box: Box): Box {
    const width = Math.max(1, Math.min(maxW, Math.round(box.width)));
    const height = Math.max(1, Math.min(maxH, Math.round(box.height)));
    const x = Math.max(0, Math.min(asset.width - width, Math.round(box.x)));
    const y = Math.max(0, Math.min(asset.height - height, Math.round(box.y)));
    return { x, y, width, height };
  }

  function apply(box: Box) {
    if (
      !Object.values(box).every(Number.isInteger) ||
      box.x < 0 ||
      box.y < 0 ||
      box.width < 1 ||
      box.height < 1 ||
      box.width > maxW ||
      box.height > maxH ||
      box.x + box.width > asset.width ||
      box.y + box.height > asset.height
    ) {
      setError(`区域超出原图或宽高不在 1–${maxW}×${maxH} 之间，请调整后再查看。`);
      return;
    }
    setError('');
    setRegionLoading(true);
    setApplied({ ...box });
  }

  function pickAtCenter(cx: number, cy: number, sizeOverride?: number) {
    const targetW = Math.min(sizeOverride ?? draft.width, maxW);
    const targetH = Math.min(sizeOverride ?? draft.height, maxH);
    const box = clampBox({
      x: cx - targetW / 2,
      y: cy - targetH / 2,
      width: targetW,
      height: targetH,
    });
    setDraft(box);
    apply(box);
  }

  function setPresetSize(size: number) {
    const base = applied ?? draft;
    const cx = applied ? base.x + base.width / 2 : asset.width / 2;
    const cy = applied ? base.y + base.height / 2 : asset.height / 2;
    pickAtCenter(cx, cy, size);
  }

  function updateField(key: keyof Box, raw: string) {
    if (raw.trim() === '') return;
    const parsed = Math.round(Number(raw));
    if (!Number.isFinite(parsed)) return;
    setDraft((prev) => {
      const next = { ...prev, [key]: parsed };
      if (key === 'width') next.width = Math.max(1, Math.min(maxW, parsed));
      if (key === 'height') next.height = Math.max(1, Math.min(maxH, parsed));
      if (key === 'x') next.x = Math.max(0, Math.min(asset.width - next.width, parsed));
      if (key === 'y') next.y = Math.max(0, Math.min(asset.height - next.height, parsed));
      return next;
    });
  }

  function onOutlineDown(event: React.PointerEvent) {
    if (!applied) return;
    event.preventDefault();
    event.stopPropagation();
    dragRef.current = { startX: event.clientX, startY: event.clientY, box: { ...applied } };
    setDragBox({ ...applied });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function onOutlineMove(event: React.PointerEvent) {
    if (!dragRef.current || !pickerRef.current) return;
    const img = pickerRef.current.querySelector('img');
    if (!img) return;
    const rect = img.getBoundingClientRect();
    const dx = ((event.clientX - dragRef.current.startX) / rect.width) * asset.width;
    const dy = ((event.clientY - dragRef.current.startY) / rect.height) * asset.height;
    const next = clampBox({
      ...dragRef.current.box,
      x: dragRef.current.box.x + dx,
      y: dragRef.current.box.y + dy,
    });
    setDragBox(next);
  }

  function onOutlineUp(event: React.PointerEvent) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (dragRef.current && dragBox) {
      setDraft(dragBox);
      apply(dragBox);
    }
    dragRef.current = null;
    setDragBox(null);
  }

  const displayBox = dragBox ?? applied;
  const regionUrl = applied
    ? `/api/assets/${asset.id}/region?` + new URLSearchParams(Object.fromEntries(Object.entries(applied).map(([k, v]) => [k, String(v)])))
    : '';

  return (
    <>
      {!hideTrigger && (
        <button className="secondary full" onClick={() => setOpen(true)}>
          <Maximize2 size={14} />
          高清整图／原尺寸局部
        </button>
      )}
      <dialog
        ref={dialog}
        role="dialog"
        aria-labelledby={heading}
        className="review-image-dialog"
        onCancel={(event) => {
          event.preventDefault();
          setOpen(false);
        }}
        onMouseDown={(event) => {
          if (event.target === dialog.current) setOpen(false);
        }}
      >
        <div className="review-request-heading">
          <h2 id={heading}>{asset.name} · 看图核查</h2>
          <button className="icon-btn" aria-label="关闭看图窗口" onClick={() => setOpen(false)}>
            <X size={18} />
          </button>
        </div>
        <p className="viewer-subtitle">
          源图 <span className="tabular">{asset.width} × {asset.height}</span> · 整图用于构图与色彩，局部取自原文件 1:1 解码 RGB，不创建裁剪候选。
        </p>
        <div className="viewer-controls">
          <label>
            整图预览长边
            <select value={edge} onChange={(e) => setEdge(Number(e.target.value))}>
              <option value={1024}>快速 · 1024px</option>
              <option value={1536}>正式 · 1536px（推荐）</option>
              <option value={2048}>细看 · 2048px</option>
            </select>
          </label>
          <div className="viewer-presets" role="group" aria-label="局部窗口像素尺寸">
            <span>局部窗口</span>
            {REGION_PRESETS.map((size) => {
              const effectiveW = Math.min(size, maxW);
              const effectiveH = Math.min(size, maxH);
              const activePreset = draft.width === effectiveW && draft.height === effectiveH;
              return (
                <button
                  key={size}
                  type="button"
                  className={activePreset ? 'chip-btn active' : 'chip-btn'}
                  disabled={!previewSize}
                  onClick={() => setPresetSize(size)}
                >
                  {size}px
                </button>
              );
            })}
          </div>
          <a className="secondary" href={`/api/assets/${asset.id}/view`} target="_blank" rel="noreferrer">
            新标签看原图
          </a>
        </div>
        {error && (
          <p className="field-error" role="alert">
            {error}
          </p>
        )}
        <div className="review-image-grid">
          <section>
            <h3>完整构图预览</h3>
            <p className="viewer-hint">
              {previewSize ? `实际预览 ${previewSize.join(' × ')}（原图较小时不放大）。点击画面定位或拖动绿框查看 1:1 细节。` : '正在解码预览图…'}
            </p>
            <div ref={pickerRef} className="region-picker-wrap">
              <button
                type="button"
                className="region-picker"
                aria-label="在整图中选择局部中心，键盘激活则选择画面中央"
                disabled={!previewSize}
                onClick={(event) => {
                  const img = event.currentTarget.querySelector('img');
                  if (!img) return;
                  const rect = img.getBoundingClientRect();
                  const cx = event.detail === 0 ? asset.width / 2 : ((event.clientX - rect.left) / rect.width) * asset.width;
                  const cy = event.detail === 0 ? asset.height / 2 : ((event.clientY - rect.top) / rect.height) * asset.height;
                  pickAtCenter(cx, cy);
                }}
              >
                {open && (
                  <img
                    src={`/api/assets/${asset.id}/view?max_edge=${edge}`}
                    alt="对应版本的完整构图预览"
                    onLoad={(e) => setPreviewSize([e.currentTarget.naturalWidth, e.currentTarget.naturalHeight])}
                    onError={() => setError('预览读取失败；若源文件已改变，请重新导入。')}
                  />
                )}
              </button>
              {!previewSize && open && (
                <div className="viewer-loading" role="status">
                  <LoaderCircle size={20} className="spin" />
                  <span>正在加载预览…</span>
                </div>
              )}
              {displayBox && previewSize && (
                <div
                  className={`region-outline ${dragBox ? 'is-dragging' : ''}`}
                  style={{
                    left: `${(displayBox.x / asset.width) * 100}%`,
                    top: `${(displayBox.y / asset.height) * 100}%`,
                    width: `${(displayBox.width / asset.width) * 100}%`,
                    height: `${(displayBox.height / asset.height) * 100}%`,
                  }}
                  onPointerDown={onOutlineDown}
                  onPointerMove={onOutlineMove}
                  onPointerUp={onOutlineUp}
                  onPointerCancel={onOutlineUp}
                  title="拖动调整局部检查区域"
                />
              )}
            </div>
            <details>
              <summary>按原图像素坐标精确选择</summary>
              <div className="settings-form">
                {(['x', 'y', 'width', 'height'] as const).map((key) => {
                  const label = { x: '横向起点', y: '纵向起点', width: '区域宽度', height: '区域高度' }[key];
                  const maxVal = key === 'width' ? maxW : key === 'height' ? maxH : key === 'x' ? asset.width - 1 : asset.height - 1;
                  return (
                    <label key={key}>
                      {label}
                      <input
                        type="number"
                        min={key === 'width' || key === 'height' ? 1 : 0}
                        max={Math.max(1, maxVal)}
                        value={draft[key]}
                        onChange={(e) => updateField(key, e.target.value)}
                      />
                    </label>
                  );
                })}
              </div>
              <button className="secondary" onClick={() => apply(draft)}>
                查看原尺寸局部
              </button>
            </details>
          </section>
          <section>
            <h3>原尺寸 RGB 局部（1:1 像素）</h3>
            {applied ? (
              <>
                <p className="viewer-hint tabular">
                  起点 ({applied.x}, {applied.y}) · 尺寸 {applied.width} × {applied.height} px · 宽于窗口时可滚动查看
                </p>
                <div className="source-region">
                  {regionLoading && (
                    <div className="viewer-loading" role="status">
                      <LoaderCircle size={18} className="spin" />
                      <span>正在提取 1:1 像素…</span>
                    </div>
                  )}
                  {open && (
                    <img
                      key={regionUrl}
                      src={regionUrl}
                      width={applied.width}
                      height={applied.height}
                      alt="原尺寸局部证据图"
                      onLoad={() => setRegionLoading(false)}
                      onError={() => {
                        setRegionLoading(false);
                        setError('局部读取失败，请检查坐标或源文件是否发生变化。');
                      }}
                    />
                  )}
                </div>
                <a className="secondary" href={regionUrl} target="_blank" rel="noreferrer">
                  单独打开这个局部
                </a>
              </>
            ) : (
              <div className="viewer-empty-region">
                <p>点击左侧预览中的任意疑点位置（如人物眼部、高光边缘或暗部噪点），即可查看原文件 1:1 解码像素。</p>
                <button className="secondary" disabled={!previewSize} onClick={() => pickAtCenter(asset.width / 2, asset.height / 2)}>
                  先查看画面中央区域
                </button>
              </div>
            )}
          </section>
        </div>
        <p className="modal-note">局部不代替完整构图判断。整图预览不能确认的细节，应追加证据或保留不确定。</p>
      </dialog>
    </>
  );
}

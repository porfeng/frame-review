import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, LoaderCircle, RotateCcw, RotateCw, ScanLine } from 'lucide-react';
import { api, errorMessage, type Node } from './api';
import './preparation.css';

type Profile = {
  asset_id: string;
  rotation: number;
  region: number[];
  content_kind: string;
  scan_mode: boolean;
  confirmed: boolean;
  revision: number;
  normalized_asset_id: string | null;
  suggestions: any;
};

type Entry = {
  source: { id: string; name: string; width: number; height: number; format: string };
  profile: Profile;
  state: string;
  family_id: string;
  versions: { id: string; name: string; format: string; normalized_asset_id: string | null }[];
};

const names: Record<string, string> = { photo: '照片', contact_sheet: '联系表', reference: '参考资料' };
const MIN_REGION_GAP = 0.05;

export function PreparationPanel({
  imageIds,
  onNotify,
  onApplied,
  onOpen,
}: {
  imageIds: string[];
  onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  onApplied: () => void;
  onOpen: (id: string) => void;
}) {
  const [rows, setRows] = useState<Entry[]>([]);
  const [index, setIndex] = useState(0);
  const [dirty, setDirty] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [autoOrientation, setAutoOrientation] = useState(true);
  const [autoBorder, setAutoBorder] = useState(true);
  const live = useRef(true);
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; box: number[]; mode: string } | null>(null);
  const active = rows[index];
  const profile = active?.profile;

  const reload = async () => {
    const result = await api('/preparations/query', 'POST', { image_ids: imageIds });
    if (live.current) {
      setRows(result.items);
      setIndex((curr) => Math.min(curr, Math.max(0, result.items.length - 1)));
      setDirty(new Set());
    }
  };

  useEffect(() => {
    live.current = true;
    reload().catch((e) => setError(errorMessage(e)));
    return () => {
      live.current = false;
    };
  }, [imageIds.join(',')]);

  const edit = (values: Partial<Profile>) => {
    if (!active) return;
    setRows((previous) =>
      previous.map((row) =>
        row.source.id === active.source.id ? { ...row, profile: { ...row.profile, ...values, confirmed: false } } : row,
      ),
    );
    setDirty((old) => new Set(old).add(active.source.id));
    setError('');
  };

  const setRegionEdge = (edgeIndex: number, raw: string) => {
    if (!profile || raw.trim() === '') return;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    const bounded = Math.max(0, Math.min(1, parsed));
    const next = [...profile.region];
    if (edgeIndex === 0) next[0] = Math.min(bounded, next[2] - MIN_REGION_GAP);
    else if (edgeIndex === 1) next[1] = Math.min(bounded, next[3] - MIN_REGION_GAP);
    else if (edgeIndex === 2) next[2] = Math.max(bounded, next[0] + MIN_REGION_GAP);
    else next[3] = Math.max(bounded, next[1] + MIN_REGION_GAP);
    edit({ region: next });
  };

  async function save(entry: Entry) {
    return (await api(`/assets/${entry.source.id}/preparation`, 'PATCH', {
      expected_revision: entry.profile.revision,
      rotation: entry.profile.rotation,
      region: entry.profile.region,
      content_kind: entry.profile.content_kind,
      scan_mode: entry.profile.scan_mode,
      confirmed: true,
    })) as Entry;
  }

  async function confirmAll() {
    setBusy(true);
    setError('');
    try {
      for (const row of rows) {
        if (dirty.has(row.source.id) || !row.profile.confirmed) await save(row);
      }
      await reload();
      onNotify('已确认当前所选输入设置，源文件保持不变', 'success');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function run(type: string, ids: string[]) {
    const node: Node = {
      id: 'prepare',
      type,
      inputs: { images: 'input.images' },
      params: type === 'auto_prepare_inputs' ? { correct_orientation: autoOrientation, trim_scan_borders: autoBorder } : {},
    };
    const validationPlan = {
      name:
        type === 'inspect_inputs'
          ? '检查评测输入'
          : type === 'auto_prepare_inputs'
            ? '自动整理评测输入'
            : '生成标准化评测副本',
      scope: { type: 'selected_images', image_ids: ids, input_policy: 'as_selected' },
      nodes: [node],
    };
    const job = await api('/jobs', 'POST', validationPlan);
    setProgress('任务已加入本地队列');
    while (live.current) {
      const state = await api('/jobs/' + job.id);
      setProgress(`${state.status === 'queued' ? '等待处理' : '正在处理'} ${state.completed}/${state.total || ids.length}`);
      if (['completed', 'partial_failed', 'failed', 'paused', 'cancelled'].includes(state.status)) {
        if (state.errors.length) throw new Error(state.errors.map((e: any) => e.message).join('；'));
        await reload();
        setProgress(state.status === 'completed' ? '已完成' : '任务已停止，可在评审任务中继续');
        if (['standardize_inputs', 'auto_prepare_inputs'].includes(type) && state.status === 'completed') onApplied();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
  }

  async function inspect() {
    setBusy(true);
    setError('');
    try {
      if (dirty.size) throw new Error('请先确认当前修改，再检查输入；已确认的方向和区域不会被检测覆盖。');
      await run('inspect_inputs', rows.map((row) => row.source.id));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      if (live.current) setBusy(false);
    }
  }

  async function automatic() {
    setBusy(true);
    setError('');
    try {
      if (dirty.size) throw new Error('有未保存的手动修改，请先确认，或关闭后重新打开以放弃草稿。');
      await run('auto_prepare_inputs', rows.map((row) => row.source.id));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      if (live.current) setBusy(false);
    }
  }

  async function render() {
    setBusy(true);
    setError('');
    try {
      if (dirty.size) throw new Error('请先确认当前修改，再生成副本。');
      const selected = rows.filter((row) => row.profile.confirmed && row.profile.content_kind === 'photo');
      if (!selected.length) throw new Error('请先确认至少一张照片的方向与有效区域。');
      await run('standardize_inputs', selected.map((row) => row.source.id));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      if (live.current) setBusy(false);
    }
  }

  function pointer(event: React.PointerEvent, mode: string) {
    if (!profile || busy) return;
    event.preventDefault();
    event.stopPropagation();
    drag.current = { x: event.clientX, y: event.clientY, box: [...profile.region], mode };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function endDrag(event: React.PointerEvent) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    drag.current = null;
  }

  function move(event: React.PointerEvent) {
    if (!drag.current || !frame.current) return;
    const rect = frame.current.getBoundingClientRect();
    const d = drag.current;
    const dx = (event.clientX - d.x) / rect.width;
    const dy = (event.clientY - d.y) / rect.height;
    const b = [...d.box];
    if (d.mode === 'move') {
      const x = Math.max(-b[0], Math.min(1 - b[2], dx));
      const y = Math.max(-b[1], Math.min(1 - b[3], dy));
      b[0] += x;
      b[2] += x;
      b[1] += y;
      b[3] += y;
    } else {
      if (d.mode.includes('w')) b[0] = Math.max(0, Math.min(b[2] - MIN_REGION_GAP, d.box[0] + dx));
      if (d.mode.includes('e')) b[2] = Math.min(1, Math.max(b[0] + MIN_REGION_GAP, d.box[2] + dx));
      if (d.mode.includes('n')) b[1] = Math.max(0, Math.min(b[3] - MIN_REGION_GAP, d.box[1] + dy));
      if (d.mode.includes('s')) b[3] = Math.min(1, Math.max(b[1] + MIN_REGION_GAP, d.box[3] + dy));
    }
    edit({ region: b });
  }

  if (!active || !profile) return <div className="preparation-loading">{error || '正在读取输入设置…'}</div>;

  const rotated = profile.rotation === 90 || profile.rotation === 270;
  const width = rotated ? active.source.height : active.source.width;
  const height = rotated ? active.source.width : active.source.height;
  const regionW = Math.max(0, profile.region[2] - profile.region[0]);
  const regionH = Math.max(0, profile.region[3] - profile.region[1]);
  const area = regionW * regionH * 100;
  const estPxW = Math.round(regionW * width);
  const estPxH = Math.round(regionH * height);
  const confirmed = rows.filter((row) => row.profile.confirmed && !dirty.has(row.source.id)).length;
  const turn = (step: number) => edit({ rotation: (profile.rotation + step + 360) % 360, region: [0, 0, 1, 1] });

  return (
    <div className="preparation-panel">
      <p className="preparation-intro">
        默认由程序自动判断并生成评测副本。可靠时校正方向、去除扫描外框；不确定项保留画面并标记。原图不变；下面的调框只用于可选复核。
      </p>
      <div className="preparation-summary">
        <span>
          {rows.length} 个文件 · 已处理/确认 {confirmed}
        </span>
        <span>{rows.filter((r) => r.profile.content_kind !== 'photo').length} 个参考输入不参评</span>
        <button className="primary" disabled={busy || dirty.size > 0} onClick={automatic}>
          <ScanLine size={15} />
          自动整理并生成副本
        </button>
      </div>
      <div className="preparation-auto-options">
        <label className="check-label">
          <input type="checkbox" checked={autoOrientation} disabled={busy} onChange={(e) => setAutoOrientation(e.target.checked)} />
          自动方向校正（EXIF / 同名 JPG 对齐）
        </label>
        <label className="check-label">
          <input type="checkbox" checked={autoBorder} disabled={busy} onChange={(e) => setAutoBorder(e.target.checked)} />
          自动去除可靠的扫描外框
        </label>
      </div>
      {error && (
        <div role="alert" className="error-block">
          {error}
        </div>
      )}
      {progress && (
        <p role="status" className="preparation-progress">
          {busy && <LoaderCircle size={15} className="spin" />}
          {progress}
        </p>
      )}
      <details className="preparation-inspection">
        <summary>可选：查看检测结果或手动复核</summary>
        <div className="preparation-layout">
          <nav className="preparation-files" aria-label="待整理文件">
            {rows.map((row, i) => (
              <button key={row.source.id} disabled={busy} className={i === index ? 'active' : ''} onClick={() => setIndex(i)}>
                <b>{row.source.name}</b>
                <small>
                  {names[row.profile.content_kind]} ·{' '}
                  {dirty.has(row.source.id) ? '未保存' : row.state === 'ready' ? '副本已生成' : row.profile.confirmed ? '已确认' : '待确认'}
                </small>
              </button>
            ))}
          </nav>
          <section className="preparation-editor">
            <div className="preparation-current">
              <b>{active.source.name}</b>
              <span className="tabular">
                {index + 1}/{rows.length}
              </span>
              <button disabled={busy || index === 0} className="icon-btn" title="上一张" aria-label="上一张" onClick={() => setIndex(index - 1)}>
                <ChevronLeft size={17} />
              </button>
              <button
                disabled={busy || index === rows.length - 1}
                className="icon-btn"
                title="下一张"
                aria-label="下一张"
                onClick={() => setIndex(index + 1)}
              >
                <ChevronRight size={17} />
              </button>
            </div>
            <div className="preparation-options">
              <label>
                资料类型
                <select
                  aria-label="资料类型"
                  disabled={busy}
                  value={profile.content_kind}
                  onChange={(e) => edit({ content_kind: e.target.value })}
                >
                  <option value="photo">照片 · 参与评测</option>
                  <option value="contact_sheet">联系表 · 单列不参评</option>
                  <option value="reference">参考资料 · 不参评</option>
                </select>
              </label>
              <label className="check-label">
                <input disabled={busy} type="checkbox" checked={profile.scan_mode} onChange={(e) => edit({ scan_mode: e.target.checked })} />
                扫描图，检查片框与留白
              </label>
            </div>
            <div className="preparation-rotate">
              <button className="secondary" disabled={busy || profile.content_kind !== 'photo'} onClick={() => turn(-90)}>
                <RotateCcw size={15} />
                左转 90°
              </button>
              <span className="tabular">顺时针 {profile.rotation}°</span>
              <button className="secondary" disabled={busy || profile.content_kind !== 'photo'} onClick={() => turn(90)}>
                <RotateCw size={15} />
                右转 90°
              </button>
              <button className="text-btn" disabled={busy} onClick={() => edit({ region: [0, 0, 1, 1] })}>
                有效区域恢复整图
              </button>
            </div>
            <div className="preparation-canvas-wrap">
              <div
                ref={frame}
                className="crop-frame preparation-canvas"
                style={{ aspectRatio: `${width}/${height}`, width: `min(100%, ${Math.min(650, (490 * width) / height)}px)` }}
              >
                <img
                  src={`/api/assets/${active.source.id}/preparation/preview?rotation=${profile.rotation}&v=${profile.revision}`}
                  alt="方向与有效区域预览"
                />
                {profile.content_kind === 'photo' && (
                  <div
                    className="crop-box"
                    style={{
                      left: `${profile.region[0] * 100}%`,
                      top: `${profile.region[1] * 100}%`,
                      width: `${regionW * 100}%`,
                      height: `${regionH * 100}%`,
                    }}
                    onPointerDown={(e) => pointer(e, 'move')}
                    onPointerMove={move}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                  >
                    {['nw', 'ne', 'sw', 'se'].map((corner) => (
                      <button
                        type="button"
                        key={corner}
                        className={`preparation-handle ${corner}`}
                        aria-label={`调整有效区域 ${corner}`}
                        onPointerDown={(e) => pointer(e, corner)}
                        onPointerMove={move}
                        onPointerUp={endDrag}
                        onPointerCancel={endDrag}
                      />
                    ))}
                  </div>
                )}
              </div>
            </div>
            {profile.content_kind === 'photo' ? (
              <>
                <p className="crop-hint">
                  有效区域保留 <span className="tabular">{area.toFixed(1)}%</span>（约 <span className="tabular">{estPxW} × {estPxH} px</span>）·
                  这里只去扫描边框，构图裁剪另用裁剪模块。改变方向后区域会重置。
                </p>
                <div className="preparation-coordinates">
                  {['左边界', '上边界', '右边界', '下边界'].map((label, i) => (
                    <label key={label}>
                      {label}
                      <input
                        aria-label={label}
                        disabled={busy}
                        type="number"
                        min="0"
                        max="1"
                        step="0.001"
                        value={Number(profile.region[i].toFixed(5))}
                        onChange={(e) => setRegionEdge(i, e.target.value)}
                      />
                    </label>
                  ))}
                </div>
              </>
            ) : (
              <p className="crop-hint">此文件单独保留在“联系表与参考图”，不参与照片评分与推荐。</p>
            )}
            {profile.suggestions.orientation && (
              <p className="preparation-suggestion">
                方向：{profile.suggestions.orientation.note}
                {profile.suggestions.orientation.rotation !== undefined ? `（建议 ${profile.suggestions.orientation.rotation}°）` : ''}
              </p>
            )}
            {profile.suggestions.border && <p className="preparation-suggestion">区域：{profile.suggestions.border.note}</p>}
            {profile.suggestions.automation?.issues?.length > 0 && (
              <div className="preparation-warning" role="status">
                自动处理提示：{profile.suggestions.automation.issues.join('；')}
              </div>
            )}
            <div className="preparation-versions">
              <b>同名版本 · 仅关联</b>
              {active.versions.map((v) => (
                <span key={v.id}>
                  {v.name}
                  {v.normalized_asset_id && (
                    <button className="text-btn" disabled={busy} onClick={() => onOpen(v.normalized_asset_id!)}>
                      查看副本
                    </button>
                  )}
                </span>
              ))}
            </div>
            {profile.normalized_asset_id && !dirty.has(active.source.id) && (
              <button className="secondary" disabled={busy} onClick={() => onOpen(profile.normalized_asset_id!)}>
                查看当前标准化副本
              </button>
            )}
          </section>
        </div>
        <div className="preparation-bottom">
          <span>副本为 8 位 sRGB PNG，保留有效区域原像素尺寸；16 位原始 TIF 完整保留。只整理输入，不调用评分模型。</span>
          <button className="secondary" disabled={busy || dirty.size > 0} onClick={inspect}>
            仅检查建议
          </button>
          <button className="secondary" disabled={busy} onClick={confirmAll}>
            <Check size={15} />
            确认手动设置
          </button>
          <button className="secondary" disabled={busy || !confirmed || dirty.size > 0} onClick={render}>
            按已确认设置生成
          </button>
        </div>
      </details>
    </div>
  );
}

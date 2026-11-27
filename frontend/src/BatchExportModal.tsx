import { useEffect, useMemo, useState } from 'react';
import { ArrowDownToLine, FolderOpen, LoaderCircle } from 'lucide-react';
import { api, errorMessage, type Job } from './api';
import { useUI } from './i18n';
import { Modal } from './Modal';

export type ExportKeptItem = {
  id: string;
  name: string;
  root_id?: string;
  kind?: string;
  parent_id?: string | null;
  versionLabel: string;
  isCrop: boolean;
  cropIndex?: number;
};

export type ExportStartedMeta = {
  destDir?: string;
  copiedCount: number;
  reportCount: number;
};

function sanitizeBaseName(raw: string): { stem: string; ext: string } {
  const leaf = raw.replace(/^.*[/\\]/, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const dot = leaf.lastIndexOf('.');
  if (dot > 0) {
    return { stem: leaf.slice(0, dot).slice(0, 90).trim() || 'photo', ext: leaf.slice(dot) };
  }
  return { stem: leaf.slice(0, 90).trim() || 'photo', ext: '.jpg' };
}

export function predictExportFilenames(items: ExportKeptItem[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();
  const cropCounter = new Map<string, number>();

  for (const it of items) {
    const { stem, ext } = sanitizeBaseName(it.name);
    const outExt = it.isCrop ? '.png' : ext;
    let baseStem = stem;
    if (it.isCrop) {
      const rid = it.root_id ?? it.parent_id ?? it.id;
      const idx = it.cropIndex ?? (cropCounter.get(rid) ?? 0) + 1;
      cropCounter.set(rid, idx);
      baseStem = `${stem}_crop${idx}`;
    } else if (it.kind === 'standardized' && used.has(`${stem}${outExt}`.toLowerCase())) {
      baseStem = `${stem}_std`;
    }
    let candidate = `${baseStem}${outExt}`;
    if (used.has(candidate.toLowerCase())) {
      candidate = `${baseStem}_${it.id.slice(-6)}${outExt}`;
      let n = 2;
      while (used.has(candidate.toLowerCase())) {
        candidate = `${baseStem}_${it.id.slice(-6)}_${n}${outExt}`;
        n += 1;
      }
    }
    used.add(candidate.toLowerCase());
    result.set(it.id, candidate);
  }
  return result;
}

export function BatchExportModal({
  batch,
  keptItems,
  onStarted,
  onClose,
}: {
  batch: any;
  keptItems: ExportKeptItem[];
  onStarted: (jobs: Job[], summary: string, meta?: ExportStartedMeta) => void;
  onClose: () => void;
}) {
  const { t } = useUI();
  const [wantCopy, setWantCopy] = useState(keptItems.length > 0);
  const [wantReport, setWantReport] = useState(true);
  const [copyDest, setCopyDest] = useState('');
  const [separateReportDir, setSeparateReportDir] = useState(false);
  const [reportLocation, setReportLocation] = useState<'project' | 'source' | 'custom'>('project');
  const [reportDest, setReportDest] = useState('');
  const [busy, setBusy] = useState(false);
  const [pickingFor, setPickingFor] = useState<'copy' | 'report' | null>(null);
  const [error, setError] = useState('');
  const [serverPreview, setServerPreview] = useState<Map<string, { filename: string; renamed_for_collision: boolean; already_exists_same: boolean }> | null>(null);
  const [destError, setDestError] = useState('');

  const predictedNames = useMemo(() => predictExportFilenames(keptItems), [keptItems]);
  const keptIdsKey = useMemo(() => keptItems.map((it) => it.id).join(','), [keptItems]);

  useEffect(() => {
    const dest = copyDest.trim();
    if (!wantCopy || !dest || !keptItems.length) {
      setServerPreview(null);
      setDestError('');
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      api<{ items: { asset_id: string; filename: string; renamed_for_collision: boolean; already_exists_same: boolean }[] }>(
        '/export/preview-names',
        'POST',
        { destination: dest, image_ids: keptItems.map((it) => it.id), flat: true },
      )
        .then((res) => {
          if (!live) return;
          const map = new Map<string, { filename: string; renamed_for_collision: boolean; already_exists_same: boolean }>();
          for (const it of res.items ?? []) map.set(it.asset_id, it);
          setServerPreview(map);
          setDestError('');
        })
        .catch((e) => {
          if (!live) return;
          setServerPreview(null);
          setDestError(errorMessage(e));
        });
    }, 240);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [wantCopy, copyDest, keptIdsKey]);

  const rootCounts = new Map<string, number>();
  for (const it of keptItems) {
    const rid = it.root_id ?? it.parent_id ?? it.id;
    rootCounts.set(rid, (rootCounts.get(rid) ?? 0) + 1);
  }
  const multiVersionPhotos = [...rootCounts.values()].filter((c) => c > 1).length;
  const adoptedCropCount = keptItems.filter((it) => it.isCrop).length;
  const reportScopeIds = useMemo(
    () => Array.from(new Set([...(batch.image_ids ?? []), ...keptItems.map((it) => it.id)])),
    [batch.image_ids, keptItems],
  );

  async function pickFolder(target: 'copy' | 'report') {
    setPickingFor(target);
    setError('');
    try {
      const res = await api<{ path: string | null }>('/import/choose-directory', 'POST');
      if (res.path) {
        if (target === 'copy') setCopyDest(res.path);
        else setReportDest(res.path);
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPickingFor(null);
    }
  }

  async function submit() {
    if (!wantCopy && !wantReport) return;
    setBusy(true);
    setError('');
    try {
      const plans: { plan: any; label: string }[] = [];
      const unifiedDir = copyDest.trim();
      if (wantCopy) {
        if (!keptItems.length) throw new Error(t('本批次还没有标星「★ 保留」的照片。', 'No kept photos in this batch.'));
        if (!unifiedDir) throw new Error(t('请选择精选导出目录。', 'Choose a destination folder for kept photos.'));
        plans.push({
          label: t(`复制 ${keptItems.length} 张精选`, `Copy ${keptItems.length} kept`),
          plan: {
            name: `${batch.name} · 复制精选照片 (${keptItems.length}张)`,
            batch_id: batch.id,
            scope: { image_ids: keptItems.map((it) => it.id), input_policy: 'as_selected' },
            nodes: [{ id: 'copy', type: 'export_crops', inputs: { images: 'input.images' }, params: { destination: unifiedDir, flat: true } }],
          },
        });
      }
      if (wantReport) {
        // Default: put report right alongside kept photos inside the same chosen folder!
        const useUnified = wantCopy && !separateReportDir && Boolean(unifiedDir);
        const effLocation = useUnified ? 'custom' : reportLocation;
        const effDest = useUnified ? unifiedDir : reportDest.trim();
        if (effLocation === 'custom' && !effDest) {
          throw new Error(t('请指定报告保存目录。', 'Specify a custom report directory.'));
        }
        plans.push({
          label: t(`报告含 ${reportScopeIds.length} 张`, `Report (${reportScopeIds.length})`),
          plan: {
            name: `${batch.name} · 导出报告`,
            batch_id: batch.id,
            scope: { image_ids: reportScopeIds, input_policy: 'as_selected' },
            nodes: [
              {
                id: 'report',
                type: 'export_report',
                inputs: { images: 'input.images' },
                params: {
                  location: effLocation,
                  ...(effLocation === 'custom' ? { destination: effDest } : {}),
                  include_related: true,
                },
              },
            ],
          },
        });
      }
      for (const entry of plans) {
        await api('/plans/validate', 'POST', entry.plan);
      }
      const created: Job[] = [];
      for (const entry of plans) {
        created.push(await api<Job>('/jobs', 'POST', entry.plan));
      }
      onStarted(created, plans.map((p) => p.label).join('，'), {
        destDir: wantCopy ? unifiedDir : reportLocation === 'custom' ? reportDest.trim() : undefined,
        copiedCount: wantCopy ? keptItems.length : 0,
        reportCount: wantReport ? reportScopeIds.length : 0,
      });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const needsSeparateReportDir = wantReport && (!wantCopy || separateReportDir);
  const canSubmit =
    !busy &&
    !destError &&
    (wantCopy || wantReport) &&
    (!wantCopy || (keptItems.length > 0 && Boolean(copyDest.trim()))) &&
    (!needsSeparateReportDir || reportLocation !== 'custom' || Boolean(reportDest.trim()));

  return (
    <Modal title={t('导出精选与报告', 'Export Keepers & Report')} className="composer-modal" onClose={() => !busy && onClose()}>
      <p className="modal-note">
        {t(
          `项目：${batch.name}。默认选一个「精选」目录，同时放入保留照片（沿用原文件名）和评分报告；原图始终只读。`,
          `Project: ${batch.name}. Pick one folder to save both kept photos (with original filenames) and the review report.`,
        )}
      </p>

      <div className={`export-option-card ${wantCopy ? 'is-on' : ''}`}>
        <label className="export-option-title">
          <input type="checkbox" checked={wantCopy} disabled={!keptItems.length || busy} onChange={(e) => setWantCopy(e.target.checked)} />
          <div>
            <b>
              ★{' '}
              {t(
                `复制保留照片（${keptItems.length} 张${adoptedCropCount ? `，含 ${adoptedCropCount} 个裁剪版` : ''}）`,
                `Copy Kept Photos (${keptItems.length}${adoptedCropCount ? `, incl. ${adoptedCropCount} crops` : ''})`,
              )}
            </b>
            <small>{t('保留导入时的原文件名；裁剪版自动加 _crop1，重名时才加短后缀。', 'Preserves original filenames; crops get _crop1 suffix.')}</small>
          </div>
        </label>
        {!keptItems.length ? (
          <p className="export-hint">{t('当前还没有标星「★ 保留」的照片；可先只导出评分报告，或先标星后再复制照片。', 'No starred keepers yet. Star photos first or export report only.')}</p>
        ) : (
          wantCopy && (
            <div className="export-option-body">
              <div className="scope-preview-list" aria-label={t('最终导出文件名预览', 'Final exported filename preview')}>
                {keptItems.slice(0, 14).map((it) => {
                  const srv = serverPreview?.get(it.id);
                  const finalName = srv?.filename ?? predictedNames.get(it.id) ?? it.name;
                  return (
                    <span key={it.id} className={`scope-file-chip ${it.isCrop ? 'is-crop-item' : ''}`} title={`${t('实际导出文件名', 'Actual export filename')}: ${finalName}`}>
                      {finalName}
                      <small>{srv?.renamed_for_collision ? `${it.versionLabel} · ${t('避重名', 'renamed')}` : it.versionLabel}</small>
                    </span>
                  );
                })}
                {keptItems.length > 14 && <span className="scope-file-chip muted">+{keptItems.length - 14} {t('项', 'more')}</span>}
              </div>
              {multiVersionPhotos > 0 && (
                <p className="export-hint">
                  {t(
                    `提示：有 ${multiVersionPhotos} 张照片同时保留了多个版本（如原图与裁剪版），将按上方文件名一并复制，互不覆盖。`,
                    `Note: ${multiVersionPhotos} photo(s) have multiple versions kept; all will be copied cleanly.`,
                  )}
                </p>
              )}
              <label className="field-label">
                {t('精选导出目录（照片与报告默认放这里）', 'Destination Folder (Photos + Report)')}
                <div className="import-directory-row">
                  <input value={copyDest} disabled={busy || pickingFor !== null} onChange={(e) => setCopyDest(e.target.value)} placeholder="D:\Photos\精选保留" />
                  <button type="button" className="secondary" disabled={busy || pickingFor !== null} onClick={() => void pickFolder('copy')}>
                    <FolderOpen size={15} />
                    {t('浏览', 'Browse')}
                  </button>
                </div>
                {destError && (
                  <small className="field-error" role="alert" style={{ display: 'block', marginTop: 4 }}>
                    {destError}
                  </small>
                )}
              </label>
            </div>
          )
        )}
      </div>

      <div className={`export-option-card ${wantReport ? 'is-on' : ''}`}>
        <label className="export-option-title">
          <input type="checkbox" checked={wantReport} disabled={busy} onChange={(e) => setWantReport(e.target.checked)} />
          <div>
            <b>{t(`附评分报告（含本批全部 ${reportScopeIds.length} 张 · HTML / CSV）`, `Include Review Report (${reportScopeIds.length} photos · HTML / CSV)`)}</b>
            <small>
              {wantCopy && !separateReportDir
                ? t('自动存放在上方精选目录的独立报告子文件夹内，打开目录即可同时看到照片和报告。', 'Saved neatly in a report subfolder inside the destination folder above.')
                : t('TOPIQ 画质、Q-ReAlign 审美、AP V2.5 审美与 LLM 评语分列导出。', 'Separate TOPIQ, Q-ReAlign, AP V2.5, and LLM review columns.')}
            </small>
          </div>
        </label>
        {wantReport && (
          <div className="export-option-body">
            {wantCopy ? (
              <details className="batch-others-drawer" style={{ marginTop: 0 }}>
                <summary>{t('更多选项：把报告单独存到其他位置', 'More options: save report in a different folder')}</summary>
                <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <label className="check-label">
                    <input type="checkbox" checked={separateReportDir} disabled={busy} onChange={(e) => setSeparateReportDir(e.target.checked)} />
                    {t('使用与精选照片不同的报告存放位置', 'Use a separate folder for the report')}
                  </label>
                  {separateReportDir && (
                    <>
                      <select value={reportLocation} disabled={busy} onChange={(e) => setReportLocation(e.target.value as any)}>
                        <option value="project">{t('项目的 outputs 文件夹', 'Project outputs/ folder')}</option>
                        <option value="source">{t('原照片所在文件夹', 'Source photos folder')}</option>
                        <option value="custom">{t('指定其他文件夹', 'Custom directory')}</option>
                      </select>
                      {reportLocation === 'custom' && (
                        <div className="import-directory-row">
                          <input value={reportDest} disabled={busy || pickingFor !== null} onChange={(e) => setReportDest(e.target.value)} placeholder="D:\Photos\Reports" />
                          <button type="button" className="secondary" disabled={busy || pickingFor !== null} onClick={() => void pickFolder('report')}>
                            <FolderOpen size={15} />
                            {t('浏览', 'Browse')}
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </details>
            ) : (
              <>
                <label className="field-label">
                  {t('报告保存位置', 'Report Location')}
                  <select value={reportLocation} disabled={busy} onChange={(e) => setReportLocation(e.target.value as any)}>
                    <option value="project">{t('项目的 outputs 文件夹（推荐）', 'Project outputs/ folder')}</option>
                    <option value="source">{t('原照片所在文件夹', 'Source photos folder')}</option>
                    <option value="custom">{t('指定文件夹', 'Custom directory')}</option>
                  </select>
                </label>
                {reportLocation === 'custom' && (
                  <label className="field-label">
                    {t('指定报告目录', 'Custom Report Directory')}
                    <div className="import-directory-row">
                      <input value={reportDest} disabled={busy || pickingFor !== null} onChange={(e) => setReportDest(e.target.value)} placeholder="D:\Photos\Reports" />
                      <button type="button" className="secondary" disabled={busy || pickingFor !== null} onClick={() => void pickFolder('report')}>
                        <FolderOpen size={15} />
                        {t('浏览', 'Browse')}
                      </button>
                    </div>
                  </label>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}

      <div className="modal-bottom">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>
          {t('取消', 'Cancel')}
        </button>
        <button type="button" className="primary" disabled={!canSubmit} onClick={() => void submit()}>
          {busy ? <LoaderCircle size={15} className="spin" /> : <ArrowDownToLine size={15} />}
          {wantCopy && wantReport
            ? t(`开始导出（复制 ${keptItems.length} 张 + 报告含 ${reportScopeIds.length} 张）`, `Export (${keptItems.length} kept + ${reportScopeIds.length}-photo report)`)
            : wantCopy
              ? t(`复制 ${keptItems.length} 张保留照片`, `Copy ${keptItems.length} Kept`)
              : t(`生成本批报告 (${reportScopeIds.length} 张)`, `Export Report (${reportScopeIds.length})`)}
        </button>
      </div>
    </Modal>
  );
}

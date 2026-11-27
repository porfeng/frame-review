import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Maximize2, Square, Star, X } from 'lucide-react';
import { api, humanReviewAuthor, isAgentReviewRecord, isHumanReviewRecord, lockModalScroll, type Asset } from './api';
import { formatModelName, useUI } from './i18n';
import { AssetImage } from './AssetImage';
import { HumanReviewPanel } from './HumanReviewPanel';
import { ReviewImageViewer } from './ReviewImageViewer';
import { verdictLabels } from './resultOrder';

export function versionDisplayLabel(ver: { kind?: string; parent_id?: string | null }, cropIndex: number, t: (zh: string, en: string) => string) {
  if (ver.kind === 'standardized') return t('标准化版', 'Standardized');
  if (ver.kind === 'crop' || ver.parent_id) return t(`裁剪 #${cropIndex}`, `Crop #${cropIndex}`);
  return t('原图', 'Original');
}

export function BatchLightbox({
  items,
  activeId,
  initialVersionId,
  familyVersions,
  batchId,
  checkedIds,
  latestReviews,
  reviewsByModel,
  humanReviewsByImage,
  onSelectId,
  onToggleCheck,
  onToggleKeep,
  onBatchChanged,
  onClose,
}: {
  items: any[];
  activeId: string;
  initialVersionId?: string | null;
  familyVersions?: Record<string, any[]>;
  batchId: string;
  checkedIds: Set<string>;
  latestReviews: Map<string, any>;
  reviewsByModel?: Map<string, any[]>;
  humanReviewsByImage?: Map<string, any[]>;
  onSelectId: (id: string) => void;
  onToggleCheck: (id: string) => void;
  onToggleKeep: (id: string, currentSelected: boolean) => Promise<void>;
  onBatchChanged: () => void;
  onClose: () => void;
}) {
  const { t } = useUI();
  const [viewingVersionId, setViewingVersionId] = useState(initialVersionId || activeId);
  const [versionAsset, setVersionAsset] = useState<Asset | null>(null);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [humanOpen, setHumanOpen] = useState(false);

  const index = items.findIndex((it) => it.id === activeId);
  const current = index >= 0 ? items[index] : items[0];
  const prevItem = index > 0 ? items[index - 1] : null;
  const nextItem = index >= 0 && index < items.length - 1 ? items[index + 1] : null;

  useEffect(() => {
    setViewingVersionId(initialVersionId || activeId);
  }, [activeId, initialVersionId]);

  useEffect(() => {
    let live = true;
    api<Asset>('/assets/' + viewingVersionId)
      .then((detail) => {
        if (live) setVersionAsset(detail);
      })
      .catch(() => {
        if (live) setVersionAsset(null);
      });
    return () => {
      live = false;
    };
  }, [viewingVersionId]);

  const rootId = current ? current.root_id ?? current.parent_id ?? current.id : '';

  const versions = useMemo<any[]>(() => {
    const fam = (rootId && familyVersions?.[rootId]) || [];
    if (fam.length > 0) return fam;
    return versionAsset?.versions ?? [];
  }, [rootId, familyVersions, versionAsset]);

  // Assign deterministic 1-based crop numbering across the photo family
  const versionEntries = useMemo<any[]>(() => {
    let cropNo = 0;
    return versions.map((ver: any) => {
      const isCrop = ver.kind === 'crop' || (ver.kind !== 'standardized' && Boolean(ver.parent_id));
      if (isCrop) cropNo += 1;
      return {
        ...ver,
        label: versionDisplayLabel(ver, cropNo, t),
        isCrop,
      };
    });
  }, [versions, t]);

  const viewingEntry = versionEntries.find((v) => v.id === viewingVersionId);
  const viewingLabel = viewingEntry?.label ?? (current?.kind === 'standardized' ? t('标准化版', 'Standardized') : current?.parent_id ? t('裁剪版', 'Crop') : t('原图', 'Original'));
  const viewingIsCrop = Boolean(viewingEntry?.isCrop ?? (viewingVersionId === current?.id && current?.kind !== 'standardized' && Boolean(current?.parent_id)));
  const viewingSelected = Boolean(
    viewingEntry?.selected !== undefined
      ? viewingEntry.selected
      : versionAsset?.id === viewingVersionId
        ? versionAsset.selected
        : viewingVersionId === current?.id
          ? current?.selected
          : false,
  );

  const otherKeptVersions = versionEntries.filter((v) => v.id !== viewingVersionId && v.selected);

  const handleToggleViewingKeep = async () => {
    await onToggleKeep(viewingVersionId, viewingSelected);
    setVersionAsset((prev) => (prev && prev.id === viewingVersionId ? { ...prev, selected: !viewingSelected } : prev));
  };

  useEffect(() => {
    const unlock = lockModalScroll();
    const onKey = (event: KeyboardEvent) => {
      if (viewerOpen) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input,textarea,select,[contenteditable="true"]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'ArrowLeft' && prevItem) {
        event.preventDefault();
        onSelectId(prevItem.id);
      } else if (event.key === 'ArrowRight' && nextItem) {
        event.preventDefault();
        onSelectId(nextItem.id);
      } else if (target?.closest('button,a,summary')) {
        return;
      } else if (event.key === ' ' && !event.repeat && current) {
        event.preventDefault();
        void handleToggleViewingKeep();
      } else if (event.key.toLowerCase() === 'x' && !event.repeat && current) {
        event.preventDefault();
        onToggleCheck(viewingVersionId);
      } else if (event.key.toLowerCase() === 'f' && !event.repeat && versionAsset) {
        event.preventDefault();
        setViewerOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      unlock();
    };
  }, [viewerOpen, prevItem, nextItem, current, versionAsset, viewingVersionId, viewingSelected, onClose, onSelectId, onToggleKeep, onToggleCheck]);

  if (!current) return null;

  const isChecked = checkedIds.has(viewingVersionId);
  const rawVersionReviews: any[] = (() => {
    const byModel = reviewsByModel?.get(viewingVersionId);
    if (byModel?.length) return byModel;
    const single = latestReviews.get(viewingVersionId);
    if (single) return [single];
    if (viewingVersionId === current.id) {
      return reviewsByModel?.get(current.id) ?? (latestReviews.get(current.id) ? [latestReviews.get(current.id)] : []);
    }
    return [];
  })();
  const agentReviews: any[] = rawVersionReviews.filter((rv) => isAgentReviewRecord(rv));
  const humanReviews: any[] = (() => {
    const out: any[] = [];
    const seen = new Set<string>();
    const add = (list?: any[]) => {
      for (const rv of list ?? []) {
        if (!isHumanReviewRecord(rv)) continue;
        const key = rv.id ? String(rv.id) : `${rv.reviewer_id || rv.reviewer_name || rv.sourceText || ''}|${rv.created_at || ''}|${rv.observation || ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(rv);
      }
    };
    add(humanReviewsByImage?.get(viewingVersionId));
    add(rawVersionReviews);
    if (!humanReviewsByImage && versionAsset?.id === viewingVersionId) {
      add(versionAsset.human_reviews);
      add(versionAsset.llm_reviews);
    }
    return out;
  })();
  const isShowingBatchVersion = viewingVersionId === current.id;

  // Scores of whichever version is currently displayed
  const displayScores: { key: string; task: string; model_id: string; size?: string | null; value: number }[] = (() => {
    const famScores = viewingEntry?.model_scores;
    if (famScores && Object.keys(famScores).length > 0) {
      return Object.entries<any>(famScores).map(([model_id, s]) => ({
        key: model_id,
        task: model_id === 'topiq_nr' ? 'technical_quality' : 'aesthetic_score',
        model_id,
        size: s.size,
        value: s.value,
      }));
    }
    if (isShowingBatchVersion) {
      return Object.entries<any>(current.model_scores ?? {}).map(([model_id, s]) => ({
        key: model_id,
        task: model_id === 'topiq_nr' ? 'technical_quality' : 'aesthetic_score',
        model_id,
        size: s.size,
        value: s.value,
      }));
    }
    const seen = new Set<string>();
    const list: { key: string; task: string; model_id: string; size?: string | null; value: number }[] = [];
    for (const row of versionAsset?.assessments ?? []) {
      if (row.score === null || row.score === undefined) continue;
      const key = `${row.task}:${row.model_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ key, task: row.task, model_id: row.model_id, size: row.provenance?.size, value: row.score });
    }
    return list;
  })();

  const keepBtnLabel = viewingIsCrop
    ? viewingSelected
      ? t(`已采用${viewingLabel}`, `Adopted ${viewingLabel}`)
      : t(`采用并保留${viewingLabel}`, `Adopt ${viewingLabel}`)
    : viewingSelected
      ? t(`已保留${viewingLabel}`, `Kept ${viewingLabel}`)
      : t(`保留${viewingLabel}`, `Keep ${viewingLabel}`);

  return (
    <div className="modal-backdrop lightbox-backdrop" onMouseDown={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label={t('批次大图看片', 'Batch Lightbox')}
        className="lightbox-shell"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="lightbox-stage">
          <div className="lightbox-topbar">
            <div className="lightbox-title">
              <span className="tabular">
                {index + 1} / {items.length}
              </span>
              <b>{current.name}</b>
              <span className="lightbox-ver-pill">{viewingLabel}</span>
            </div>
            <div className="lightbox-top-actions">
              {versionAsset && (
                <button type="button" className="secondary" onClick={() => setViewerOpen(true)}>
                  <Maximize2 size={14} />
                  {t('1:1 局部细看 (F)', '1:1 Detail (F)')}
                </button>
              )}
              <button type="button" className="icon-btn" aria-label={t('关闭大图', 'Close')} onClick={onClose}>
                <X size={19} />
              </button>
            </div>
          </div>

          <div className="lightbox-canvas">
            <button
              type="button"
              className="lightbox-arrow prev"
              aria-label={t('上一张', 'Previous')}
              disabled={!prevItem}
              onClick={() => prevItem && onSelectId(prevItem.id)}
            >
              <ArrowLeft size={20} />
            </button>
            <AssetImage
              key={viewingVersionId}
              loading="eager"
              src={`/api/assets/${viewingVersionId}/view?max_edge=1536`}
              alt={`${current.name} · ${viewingLabel}`}
            />
            <button
              type="button"
              className="lightbox-arrow next"
              aria-label={t('下一张', 'Next')}
              disabled={!nextItem}
              onClick={() => nextItem && onSelectId(nextItem.id)}
            >
              <ArrowRight size={20} />
            </button>
          </div>

          <div className="lightbox-bottombar">
            <p className="detail-shortcuts">
              <kbd>←</kbd>
              <kbd>→</kbd> {t('切换', 'Nav')} <span>·</span> <kbd>Space</kbd> {t(`★ ${keepBtnLabel}`, `Keep (${viewingLabel})`)} <span>·</span> <kbd>X</kbd>{' '}
              {t('勾选', 'Check')} <span>·</span> <kbd>F</kbd> 1:1 <span>·</span> <kbd>Esc</kbd> {t('返回列表', 'Back')}
            </p>
          </div>
        </div>

        <aside className="lightbox-side">
          <div className="lightbox-primary-actions">
            <button
              type="button"
              className={viewingSelected ? 'keep-pill selected' : 'keep-pill'}
              onClick={() => void handleToggleViewingKeep()}
            >
              <Star size={15} fill={viewingSelected ? 'currentColor' : 'none'} />
              {keepBtnLabel}
            </button>
            <button type="button" className={isChecked ? 'select-pill selected' : 'select-pill'} onClick={() => onToggleCheck(viewingVersionId)}>
              {isChecked ? <Check size={15} /> : <Square size={15} />}
              {isChecked ? t(`已勾选${viewingLabel}`, `Checked ${viewingLabel}`) : t(`勾选${viewingLabel}`, `Check ${viewingLabel}`)}
            </button>
          </div>

          {otherKeptVersions.length > 0 && (
            <div className="lightbox-other-kept" role="status">
              <span>
                {t(
                  `同图其他版本已保留：${otherKeptVersions.map((v) => v.label).join('、')}（导出时将按实际保留版本复制）`,
                  `Other version kept: ${otherKeptVersions.map((v) => v.label).join(', ')}`,
                )}
              </span>
              <div className="lightbox-other-kept-actions">
                {otherKeptVersions.map((v) => (
                  <button key={v.id} type="button" className="text-btn" onClick={() => void onToggleKeep(v.id, true)}>
                    {t(`取消保留${v.label}`, `Unkeep ${v.label}`)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {versionEntries.length > 1 && (
            <div className="lightbox-block">
              <span className="lightbox-label">{t('切换版本（操作作用于当前查看版本）', 'Switch Version (actions apply to active version)')}</span>
              <div className="version-switcher">
                {versionEntries.map((ver) => {
                  const isBatchTarget = ver.id === current.id;
                  return (
                    <button
                      key={ver.id}
                      type="button"
                      className={ver.id === viewingVersionId ? 'chip-btn active' : 'chip-btn'}
                      onClick={() => setViewingVersionId(ver.id)}
                    >
                      {ver.selected ? '★ ' : ''}
                      {ver.label}
                      {isBatchTarget ? t(' · 本批评分', ' · Scored') : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="lightbox-block">
            <span className="lightbox-label">
              {t(`${viewingLabel} 评分`, `${viewingLabel} Scores`)}
            </span>
            {displayScores.length > 0 ? (
              <div className="score-pair">
                {displayScores.map((s) => (
                  <div key={s.key} className="score-cell">
                    <div className="score-cell-head">
                      <span>{s.task === 'technical_quality' ? t('画质', 'Quality') : t('审美', 'Aesthetic')}</span>
                      <span className="score-model-chip">{formatModelName(s.model_id, s.size, true)}</span>
                    </div>
                    <strong className="tabular">{s.value.toFixed(1)}</strong>
                    <div className="score-track">
                      <i style={{ width: `${Math.max(0, Math.min(100, s.value))}%` }} />
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="modal-note">{t(`${viewingLabel}尚无评分记录。`, `No scores on ${viewingLabel} yet.`)}</p>
            )}
          </div>

          {agentReviews.length > 0 && (
            <div className="lightbox-block">
              <span className="lightbox-label">
                {t(`大模型看图建议（${agentReviews.length} 个模型 · 点开看详细）`, `LLM Visual Reviews (${agentReviews.length} model(s))`)}
              </span>
              <div className="detail-llm-section" style={{ marginBottom: 0 }}>
                {agentReviews.map((rv, idx) => {
                  const modelName = rv.modelLabel || rv.model || 'LLM';
                  const verdictText = verdictLabels[rv.verdict] ?? rv.verdict ?? t('已点评', 'Reviewed');
                  return (
                    <details key={`${modelName}-${idx}`} className={`detail-llm-dropdown v-${rv.verdict || 'pending'}`}>
                      <summary title={rv.sourceText || modelName}>
                        <span className="review-model-badge">✦ {modelName}</span>
                        <span className="detail-llm-verdict">{verdictText}</span>
                      </summary>
                      <div className="detail-llm-body">
                        {rv.sourceText && (
                          <small>
                            {rv.sourceText}
                            {rv.created_at ? ` · ${new Date(rv.created_at).toLocaleString()}` : ''}
                          </small>
                        )}
                        {rv.recommendation && (
                          <p>
                            <b>{t('建议', 'Recommendation')}：</b>
                            {rv.recommendation}
                          </p>
                        )}
                        {rv.observation && <p className="lightbox-review-text">{rv.observation}</p>}
                        {rv.score_review && (
                          <p>
                            <b>{t('评分复核', 'Score check')}：</b>
                            {rv.score_review}
                          </p>
                        )}
                        {rv.conflicts && (
                          <p>
                            <b>{t('模型分歧', 'Conflicts')}：</b>
                            {rv.conflicts}
                          </p>
                        )}
                      </div>
                    </details>
                  );
                })}
              </div>
            </div>
          )}

          {humanReviews.length > 0 && (
            <div className="lightbox-block">
              <span className="lightbox-label">
                {t(`人工核查（${humanReviews.length} 条 · 点开看详细）`, `Human Reviews (${humanReviews.length})`)}
              </span>
              <div className="detail-llm-section" style={{ marginBottom: 0 }}>
                {humanReviews.map((rv, idx) => {
                  const author = humanReviewAuthor(rv, t('本机用户', 'Local User'));
                  const verdictText = verdictLabels[rv.verdict] ?? rv.verdict ?? t('已核查', 'Checked');
                  const purposeLabel = rv.review_purpose === 'spot_check' ? t('人工抽查', 'Spot Check') : t('人工核查', 'Human Review');
                  const rawSource = rv.sourceText || rv.source || author;
                  return (
                    <details key={`${rv.id ?? author}-${idx}`} className={`detail-llm-dropdown detail-human-dropdown v-${rv.verdict || 'pending'}`}>
                      <summary title={rawSource}>
                        <span className="review-human-badge">{purposeLabel}</span>
                        <span className="review-human-author">{author}</span>
                        <span className="detail-llm-verdict">{verdictText}</span>
                      </summary>
                      <div className="detail-llm-body">
                        <small>
                          {rawSource}
                          {rv.reviewer_id ? ` · ${rv.reviewer_id}` : ''}
                          {rv.created_at ? ` · ${new Date(rv.created_at).toLocaleString()}` : ''}
                          {rv.saw_images ? ` · ${t('已看图', 'Viewed')}` : ''}
                        </small>
                        {rv.observation && <p className="lightbox-review-text">{rv.observation}</p>}
                        {rv.evidence_scope && (
                          <p>
                            <b>{t('查看范围', 'Scope')}：</b>
                            {rv.evidence_scope}
                          </p>
                        )}
                        {rv.confidence && rv.confidence !== 'unknown' && (
                          <small>
                            {t('置信度', 'Confidence')}：{rv.confidence}
                          </small>
                        )}
                        {rv.recommendation && (
                          <p>
                            <b>{t('备注', 'Note')}：</b>
                            {rv.recommendation}
                          </p>
                        )}
                      </div>
                    </details>
                  );
                })}
              </div>
            </div>
          )}

          {current.reviews?.length > 0 && isShowingBatchVersion && (
            <div className="lightbox-block">
              <span className="lightbox-label">{t(`本批模型点评 (${current.reviews.length})`, `Model Critiques (${current.reviews.length})`)}</span>
              {current.reviews.map((r: any) => (
                <details key={r.id} open={current.reviews.length === 1}>
                  <summary>{formatModelName(r.model)}</summary>
                  <p className="lightbox-review-text">{r.text}</p>
                </details>
              ))}
            </div>
          )}

          <div className="lightbox-block">
            {humanOpen ? (
              <>
                <div className="review-request-heading" style={{ marginBottom: 6 }}>
                  <span className="lightbox-label">{t('人工核查记录', 'Human Review Note')}</span>
                  <button type="button" className="text-btn" onClick={() => setHumanOpen(false)}>
                    {t('收起', 'Hide')}
                  </button>
                </div>
                <HumanReviewPanel
                  key={viewingVersionId}
                  imageId={viewingVersionId}
                  name={`${current.name}（${viewingLabel}）`}
                  batchId={batchId}
                  embedded
                  onChanged={onBatchChanged}
                />
              </>
            ) : (
              <button type="button" className="secondary full" onClick={() => setHumanOpen(true)}>
                {t('记录人工核查（可选）', 'Record Human Review (optional)')}
              </button>
            )}
          </div>
        </aside>
      </section>

      {versionAsset && <ReviewImageViewer key={'lb-viewer-' + versionAsset.id} asset={versionAsset} open={viewerOpen} onOpenChange={setViewerOpen} hideTrigger />}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { Maximize2, Star, X } from 'lucide-react';
import { lockModalScroll } from './api';
import { formatModelName, useUI } from './i18n';
import { AssetImage } from './AssetImage';

export type CompareItem = {
  id: string;
  name: string;
  width?: number;
  height?: number;
  selected: boolean;
  scores: { model_id: string; size?: string | null; value: number }[];
};

export function CompareModal({
  items,
  onToggleKeep,
  onClose,
}: {
  items: CompareItem[];
  onToggleKeep: (id: string, currentSelected: boolean) => Promise<void> | void;
  onClose: () => void;
}) {
  const { t } = useUI();
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    const unlock = lockModalScroll();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      unlock();
    };
  }, [onClose]);

  const capped = items.slice(0, 4);
  const allModelIds = Array.from(new Set(capped.flatMap((it) => it.scores.map((s) => s.model_id))));
  const bestByModel = new Map<string, number>();
  for (const mid of allModelIds) {
    const vals = capped.map((it) => it.scores.find((s) => s.model_id === mid)?.value).filter((v): v is number => typeof v === 'number');
    if (vals.length) bestByModel.set(mid, Math.max(...vals));
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label={t('并排选片对比', 'Side-by-Side Comparison')}
        className="modal compare-modal"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header>
          <div>
            <h2>{t(`并排对比（${capped.length} 张）`, `Compare Photos (${capped.length})`)}</h2>
            <p className="modal-note">
              {t('直接对比构图、曝光与各模型分数，点击下方按钮决定「★ 保留」（不影响勾选列表）。', 'Compare frames and per-model scores side-by-side. Star your keepers below.')}
            </p>
          </div>
          <button className="icon-btn" aria-label={t('关闭', 'Close')} onClick={onClose}>
            <X size={19} />
          </button>
        </header>
        <div className={`compare-grid count-${capped.length}`}>
          {capped.map((item) => (
            <article key={item.id} className={`compare-card ${item.selected ? 'is-kept' : ''}`}>
              <div className="compare-image">
                <AssetImage loading="eager" src={`/api/assets/${item.id}/view?max_edge=1536`} alt={item.name} />
                <a
                  className="icon-btn preview-zoom-btn"
                  href={`/api/assets/${item.id}/view`}
                  target="_blank"
                  rel="noreferrer"
                  title={t('新标签页打开原尺寸', 'Open full resolution')}
                >
                  <Maximize2 size={14} />
                </a>
              </div>
              <div className="compare-meta">
                <b title={item.name}>{item.name}</b>
                {item.width && item.height && (
                  <small className="tabular">
                    {item.width} × {item.height}
                  </small>
                )}
              </div>
              <div className="compare-scores tabular">
                {allModelIds.length ? (
                  allModelIds.map((mid) => {
                    const row = item.scores.find((s) => s.model_id === mid);
                    const isBest = row !== undefined && bestByModel.get(mid) === row.value && capped.length > 1;
                    return (
                      <div key={mid} className={`compare-score-row ${isBest ? 'is-best' : ''}`}>
                        <span>{formatModelName(mid, row?.size, true)}</span>
                        <b>{row ? row.value.toFixed(1) : '—'}</b>
                      </div>
                    );
                  })
                ) : (
                  <small>{t('尚无评分', 'Unscored')}</small>
                )}
              </div>
              <button
                type="button"
                className={item.selected ? 'keep-pill selected full' : 'keep-pill full'}
                disabled={busyId === item.id}
                onClick={async () => {
                  setBusyId(item.id);
                  try {
                    await onToggleKeep(item.id, item.selected);
                  } finally {
                    setBusyId(null);
                  }
                }}
              >
                <Star size={14} fill={item.selected ? 'currentColor' : 'none'} />
                {item.selected ? t('已保留（我的决定）', 'Kept') : t('标记为保留', 'Keep Photo')}
              </button>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}

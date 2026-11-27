import { useId, type CSSProperties } from 'react';
import { useUI } from './i18n';

export type ScoreMetric = 'qrealign' | 'aesthetic_predictor' | 'quality';
export type ScoreRange = { metric: ScoreMetric; min: number; max: number };
export const defaultScoreRange: ScoreRange = { metric: 'qrealign', min: 0, max: 100 };
export const rangeActive = (range: ScoreRange) => range.min > 0 || range.max < 100;

export function matchesScoreRange(range: ScoreRange, score: unknown) {
  return !rangeActive(range) || (typeof score === 'number' && Number.isFinite(score) && score >= range.min && score <= range.max);
}

export function scoreRangeParams(range: ScoreRange): Record<string, string> {
  return rangeActive(range) ? { score_kind: range.metric, score_min: String(range.min), score_max: String(range.max) } : {};
}

export function metricSortPrefix(metric: ScoreMetric): string {
  if (metric === 'aesthetic_predictor') return 'ap';
  return metric;
}

export function ScoreFilter({
  value,
  onChange,
  sort,
  onSort,
  showSort = true,
  compact = false,
}: {
  value: ScoreRange;
  onChange: (value: ScoreRange) => void;
  sort?: string;
  onSort?: (value: string) => void;
  showSort?: boolean;
  compact?: boolean;
}) {
  const { t } = useUI();
  const id = useId();
  const active = rangeActive(value);
  const sortPrefix = metricSortPrefix(value.metric);

  const update = (key: 'min' | 'max', raw: string) => {
    if (raw === '') return;
    const number = Math.round(Number(raw) * 10) / 10;
    if (!Number.isFinite(number)) return;
    onChange({
      ...value,
      [key]: key === 'min' ? Math.max(0, Math.min(value.max, number)) : Math.min(100, Math.max(value.min, number)),
    });
  };

  return (
    <section className={`score-filter ${compact ? 'compact' : ''}`} aria-label={t('按模型评分范围筛选', 'Filter by model score range')}>
      <label className="score-filter-kind" htmlFor={id + '-kind'}>
        {t('分数来源模型', 'Score Model')}
        <select id={id + '-kind'} value={value.metric} onChange={(e) => onChange({ ...value, metric: e.target.value as ScoreMetric })}>
          <option value="qrealign">{t('按 Q-ReAlign 审美分', 'Q-ReAlign Aesthetic')}</option>
          <option value="aesthetic_predictor">{t('按 AP V2.5 审美分（×10）', 'AP V2.5 Aesthetic (×10)')}</option>
          <option value="quality">{t('按 TOPIQ 画质分', 'TOPIQ Quality')}</option>
        </select>
      </label>
      <div className="score-filter-range">
        <div className="score-filter-values">
          <label htmlFor={id + '-min'}>
            {t('最低分', 'Min')}
            <input id={id + '-min'} type="number" min={0} max={value.max} step="0.1" value={value.min} onChange={(e) => update('min', e.target.value)} />
          </label>
          <span>—</span>
          <label htmlFor={id + '-max'}>
            {t('最高分', 'Max')}
            <input id={id + '-max'} type="number" min={value.min} max={100} step="0.1" value={value.max} onChange={(e) => update('max', e.target.value)} />
          </label>
        </div>
        <div className="score-range-track" style={{ '--range-start': `${value.min}%`, '--range-end': `${value.max}%` } as CSSProperties}>
          <input
            type="range"
            min="0"
            max="100"
            step="0.1"
            aria-label={t('最低评分滑块', 'Minimum score slider')}
            aria-valuemax={value.max}
            value={value.min}
            style={{ zIndex: value.min >= 50 ? 4 : 2 }}
            onChange={(e) => update('min', e.target.value)}
          />
          <input
            type="range"
            min="0"
            max="100"
            step="0.1"
            aria-label={t('最高评分滑块', 'Maximum score slider')}
            aria-valuemin={value.min}
            value={value.max}
            onChange={(e) => update('max', e.target.value)}
          />
        </div>
        <small>
          {active
            ? t('仅显示该指定模型在此分数区间内的照片，未用该模型评分的隐藏，不与其他模型混排。', 'Showing only photos scored by this model in range; no cross-model mixing.')
            : t('全部分数 · 不同模型分数独立筛选，不混排不平均', 'All scores · Each model is filtered independently')}
        </small>
      </div>
      {showSort && onSort && (
        <div className="score-sort-buttons" role="group" aria-label={t('按所选模型排序', 'Sort by selected model')}>
          <button type="button" aria-pressed={sort === sortPrefix + '_asc'} onClick={() => onSort(sortPrefix + '_asc')}>
            {t('低到高 ↑', 'Low ↑')}
          </button>
          <button type="button" aria-pressed={sort === sortPrefix + '_desc'} onClick={() => onSort(sortPrefix + '_desc')}>
            {t('高到低 ↓', 'High ↓')}
          </button>
        </div>
      )}
      <button type="button" className="text-btn" disabled={!active} onClick={() => onChange({ ...value, min: 0, max: 100 })}>
        {t('重置范围', 'Reset')}
      </button>
    </section>
  );
}

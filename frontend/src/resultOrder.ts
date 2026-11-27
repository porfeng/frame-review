export type ResultOrder =
  | 'original'
  | 'qrealign_desc'
  | 'qrealign_asc'
  | 'ap_desc'
  | 'ap_asc'
  | 'quality_desc'
  | 'quality_asc'
  | 'name_asc'
  | 'name_desc'
  | 'verdict'
  | 'needs_review'
  | 'confidence';

export type SortInfo = {
  name?: string;
  quality?: number | null;
  qrealign?: number | null;
  ap?: number | null;
  verdict?: string;
  needs_review?: boolean;
  confidence?: string;
};

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const verdictOrder: Record<string, number> = { keep: 0, compare: 1, pending: 2, skip: 3 };
const confidenceOrder: Record<string, number> = { high: 0, medium: 1, low: 2 };
export const verdictLabels: Record<string, string> = { keep: '建议保留', compare: '建议比较', pending: '待复核', skip: '暂不入选' };

// Missing scores remain last for either direction; never mix different models.
export function orderResults<T>(items: readonly T[], order: ResultOrder, info: (item: T) => SortInfo): T[] {
  if (order === 'original') return [...items];
  const value = (row: SortInfo): number | string | undefined => {
    if (order.startsWith('name_')) return row.name;
    if (order === 'verdict') return verdictOrder[row.verdict ?? ''];
    if (order === 'confidence') return confidenceOrder[row.confidence ?? ''];
    if (order === 'needs_review') return row.needs_review === true ? 0 : row.needs_review === false ? 1 : undefined;
    const score = order.startsWith('quality_') ? row.quality : order.startsWith('ap_') ? row.ap : row.qrealign;
    return typeof score === 'number' && Number.isFinite(score) ? score : undefined;
  };
  return items
    .map((item, index) => ({ item, index, info: info(item) }))
    .sort((a, b) => {
      const x = value(a.info);
      const y = value(b.info);
      if (x === undefined || y === undefined) {
        if (x !== y) return x === undefined ? 1 : -1;
      } else {
        const comparison = typeof x === 'string' ? collator.compare(x, String(y)) : x - Number(y);
        if (comparison) return order.endsWith('_desc') ? -comparison : comparison;
      }
      return collator.compare(a.info.name ?? '', b.info.name ?? '') || a.index - b.index;
    })
    .map((row) => row.item);
}

import type { ResultOrder } from './resultOrder';
import { useUI } from './i18n';

export function ResultOrderSelect({
  value,
  onChange,
  scores = true,
  label,
}: {
  value: ResultOrder;
  onChange: (value: ResultOrder) => void;
  scores?: boolean;
  label?: string;
}) {
  const { t } = useUI();
  return (
    <label className="result-order">
      {label ?? t('排序方式', 'Sort By')}
      <select value={value} onChange={(event) => onChange(event.target.value as ResultOrder)}>
        <option value="original">{t('原记录顺序', 'Original Order')}</option>
        {scores && (
          <>
            <option value="qrealign_desc">{t('按 Q-ReAlign 审美：高→低', 'Q-ReAlign Aesthetic: High→Low')}</option>
            <option value="qrealign_asc">{t('按 Q-ReAlign 审美：低→高', 'Q-ReAlign Aesthetic: Low→High')}</option>
            <option value="ap_desc">{t('按 AP V2.5 审美：高→低', 'AP V2.5 Aesthetic: High→Low')}</option>
            <option value="ap_asc">{t('按 AP V2.5 审美：低→高', 'AP V2.5 Aesthetic: Low→High')}</option>
            <option value="quality_desc">{t('按 TOPIQ 画质：高→低', 'TOPIQ Quality: High→Low')}</option>
            <option value="quality_asc">{t('按 TOPIQ 画质：低→高', 'TOPIQ Quality: Low→High')}</option>
          </>
        )}
        <option value="name_asc">{t('文件名：A→Z', 'Name: A→Z')}</option>
        <option value="name_desc">{t('文件名：Z→A', 'Name: Z→A')}</option>
        <option value="verdict">{t('Agent 建议：保留→比较→待复核→跳过', 'Agent Verdict: Keep → Skip')}</option>
        <option value="needs_review">{t('需要复核的优先', 'Needs Review First')}</option>
        <option value="confidence">{t('主观置信度：高→低', 'Confidence: High→Low')}</option>
      </select>
    </label>
  );
}

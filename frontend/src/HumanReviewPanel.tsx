import { useEffect, useId, useState } from 'react';
import { api, errorMessage } from './api';

export function HumanReviewPanel({
  imageId,
  name,
  batchId,
  onChanged,
  defaultOpen = false,
  embedded = false,
}: {
  imageId: string;
  name: string;
  batchId?: string;
  onChanged?: () => void;
  defaultOpen?: boolean;
  embedded?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen || embedded);
  const [looked, setLooked] = useState(false);
  const [actors, setActors] = useState<any[]>([]);
  const [reviewer, setReviewer] = useState('本机用户');
  const [note, setNote] = useState('');
  const [verdict, setVerdict] = useState('compare');
  const [scope, setScope] = useState('整图预览，未检查原尺寸局部');
  const [purpose, setPurpose] = useState('review');
  const [needsReview, setNeedsReview] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<any>(null);
  const namesId = useId();

  useEffect(() => {
    if (!open || actors.length) return;
    let live = true;
    api('/reviewers')
      .then((rows) => {
        if (live) setActors(rows);
      })
      .catch((e) => {
        if (live) setError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [open, actors.length]);

  async function save() {
    setBusy(true);
    setError('');
    try {
      const known = actors.find((a) => a.type === 'human' && a.name === reviewer);
      const result = await api('/human-reviews', 'POST', {
        batch_id: batchId ?? null,
        image_id: imageId,
        saw_images: true,
        reviewer_name: reviewer,
        reviewer_id: known?.id ?? null,
        observation: note,
        evidence_scope: scope,
        verdict,
        needs_review: needsReview,
        review_purpose: purpose,
      });
      setSaved(result);
      setLooked(false);
      onChanged?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const formBody = (
    <>
      <p className="review-meta-line">
        {name} · <code>{imageId}</code>
      </p>
      <small>本机署名与看图均为自报，不代表身份认证或电子签名。只保存意见，不自动更改人工保留。</small>
      <label>
        署名
        <input value={reviewer} list={namesId} maxLength={100} onChange={(e) => setReviewer(e.target.value)} />
      </label>
      <datalist id={namesId}>
        {actors
          .filter((a) => a.type === 'human')
          .map((a) => (
            <option key={a.id} value={a.name} />
          ))}
      </datalist>
      <label>
        实际查看范围
        <input value={scope} onChange={(e) => setScope(e.target.value)} maxLength={1000} />
      </label>
      <label>
        人工意见
        <textarea
          value={note}
          maxLength={3000}
          onChange={(e) => setNote(e.target.value)}
          placeholder="写下你实际看到的内容、取舍或仍需核查的部分"
        />
      </label>
      <div className="human-review-row">
        <label>
          选择意见
          <select value={verdict} onChange={(e) => setVerdict(e.target.value)}>
            <option value="keep">建议保留</option>
            <option value="compare">建议比较</option>
            <option value="pending">待复核</option>
            <option value="skip">暂不入选</option>
          </select>
        </label>
        <label>
          记录用途
          <select value={purpose} onChange={(e) => setPurpose(e.target.value)}>
            <option value="review">普通人工核查</option>
            <option value="spot_check">人工抽查（仅记录覆盖，不推断质量保证）</option>
          </select>
        </label>
      </div>
      <label className="check-label">
        <input type="checkbox" checked={needsReview} onChange={(e) => setNeedsReview(e.target.checked)} />
        仍需后续复核
      </label>
      <label className="check-label">
        <input type="checkbox" checked={looked} onChange={(e) => setLooked(e.target.checked)} />
        我已实际查看这个图片版本，以上是我的人工意见
      </label>
      <button className="primary full" disabled={busy || !looked || !note.trim() || !reviewer.trim() || !scope.trim()} onClick={save}>
        {busy ? '正在保存…' : '保存人工核查'}
      </button>
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
      {saved && (
        <p role="status" className="review-saved-note">
          已保存 {saved.review_id}，批次 {saved.batch_id}
        </p>
      )}
    </>
  );

  if (embedded) {
    return (
      <section className="review-request human-review" aria-label="记录人工核查">
        <div className="review-request-heading">
          <h3>记录人工核查</h3>
        </div>
        {formBody}
      </section>
    );
  }

  return (
    <details
      className="review-request human-review"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>记录人工核查</summary>
      {formBody}
    </details>
  );
}

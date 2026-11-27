import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from './api';
import { useUI } from './i18n';
import { TaskProgress } from './TaskProgress';
import { CachePolicySelect, type CachePolicy } from './CachePolicySelect';

const activeStates = ['queued', 'running', 'pausing', 'paused', 'cancelling'];
const labels: Record<string, string> = {
  queued: '等待运行',
  running: '处理中',
  pausing: '正在暂停',
  paused: '已暂停',
  cancelling: '正在取消',
  cancelled: '已取消',
  completed: '已完成',
  partial_failed: '部分完成',
  failed: '失败',
};

export function QwenReviewPanel({
  imageIds,
  batchId,
  onChanged,
  defaultEnabled = false,
}: {
  imageIds: string[];
  batchId?: string;
  onChanged?: () => void;
  defaultEnabled?: boolean;
}) {
  const { lang } = useUI();
  const [cachePolicy, setCachePolicy] = useState<CachePolicy>('reuse');
  const [enabled, setEnabled] = useState(defaultEnabled);
  const [job, setJob] = useState<any>(null);
  const [mode, setMode] = useState('');
  const [ready, setReady] = useState(false);
  const [worker, setWorker] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState<any[]>([]);
  const idsKey = [...imageIds].sort().join(',');
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const scope = useRef('');
  scope.current = (batchId ?? '') + ':' + idsKey;
  const requestScope = (batchId ?? '') + ':' + idsKey;
  const pending = job && activeStates.includes(job.status);
  const jobId = job?.id;
  const resultKey = JSON.stringify(job?.outputs ?? {});

  function matches(row: any) {
    return (
      row.plan?.nodes?.length === 1 &&
      row.plan.nodes[0].type === 'detailed_aesthetics' &&
      (!batchId || row.batch_id === batchId) &&
      [...(row.asset_ids ?? [])].sort().join(',') === idsKey
    );
  }

  useEffect(() => {
    let live = true;
    setEnabled(defaultEnabled);
    setConfirmCancel(false);
    setJob(null);
    setResults([]);
    setError('');
    setReady(false);
    Promise.all([api('/settings'), api('/models'), api('/health'), api('/jobs?limit=100')])
      .then(([settings, models, health, jobs]) => {
        if (!live) return;
        const model = models.find((row: any) => row.id === 'qwen');
        setMode(settings.usage_mode ?? 'local');
        setWorker(health.worker_alive);
        setReady(Boolean(model?.files_ready && !model.missing_packages.length && !model.runtime_notes.length));
        setJob(jobs.find(matches) ?? null);
      })
      .catch((e) => {
        if (live) setError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [batchId, idsKey, defaultEnabled]);

  useEffect(() => {
    if (!jobId || !pending) return;
    let live = true;
    let inflight = false;
    const timer = window.setInterval(async () => {
      if (inflight) return;
      inflight = true;
      try {
        const next = await api('/jobs/' + jobId);
        if (!live) return;
        setJob(next);
        if (!activeStates.includes(next.status)) {
          setConfirmCancel(false);
          changed.current?.();
        }
      } catch (e) {
        if (live) setError(errorMessage(e));
      } finally {
        inflight = false;
      }
    }, 2500);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [jobId, pending]);

  useEffect(() => {
    let live = true;
    const assessmentIds = new Set<string>(
      Object.entries(job?.outputs ?? {})
        .filter(([key, value]) => key.endsWith('.assessments') && Array.isArray(value))
        .flatMap(([, value]) => value as string[]),
    );
    if (!job?.batch_id || !assessmentIds.size) {
      setResults([]);
      return;
    }
    api('/batches/' + job.batch_id)
      .then((batch) => {
        if (live) {
          setResults(
            batch.items.flatMap((item: any) =>
              item.reviews
                .filter((review: any) => assessmentIds.has(review.id) && review.task === 'detailed_aesthetics')
                .map((review: any) => ({ ...review, image_id: item.id, name: item.name })),
            ),
          );
        }
      })
      .catch((e) => {
        if (live) setError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, [jobId, job?.batch_id, resultKey]);

  async function start() {
    const submittedScope = requestScope;
    setBusy(true);
    setError('');
    try {
      const [health, jobs] = await Promise.all([api('/health'), api('/jobs?limit=100')]);
      if (!health.worker_alive) throw new Error('处理引擎未连接，请先启动本地服务。');
      const existing = jobs.find((row: any) => matches(row) && activeStates.includes(row.status));
      if (existing) {
        if (scope.current === submittedScope) setJob(existing);
        return;
      }
      const plan = {
        name: '独立Qwen看图点评',
        ...(batchId ? { batch_id: batchId } : {}),
        scope: { image_ids: imageIds, input_policy: 'as_selected' },
        nodes: [{ id: 'qwen_review', type: 'detailed_aesthetics', inputs: { images: 'input.images' }, params: { language: lang }, cache_policy: cachePolicy }],
      };
      const validation = await api('/plans/validate', 'POST', plan);
      const missing = validation.readiness.find((row: any) => !row.files_ready || row.missing_packages.length || row.runtime_notes.length);
      if (missing) {
        throw new Error('Qwen尚未就绪：' + [...missing.missing, ...missing.missing_packages, ...missing.runtime_notes].join('；'));
      }
      const created = await api('/jobs', 'POST', plan);
      if (scope.current === submittedScope) {
        setJob(created);
        setResults([]);
      }
      changed.current?.();
    } catch (e) {
      if (scope.current === submittedScope) setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function control(action: string) {
    const submittedScope = requestScope;
    const id = jobId;
    setBusy(true);
    setError('');
    try {
      await api(`/jobs/${id}/${action}`, 'POST');
      const next = await api('/jobs/' + id);
      if (scope.current === submittedScope) {
        setJob(next);
        setConfirmCancel(false);
      }
      changed.current?.();
    } catch (e) {
      if (scope.current === submittedScope) setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="review-request qwen-review" aria-label="本地Qwen看图点评">
      <div className="review-request-heading">
        <h3>本地Qwen看图点评</h3>
        <label className="check-label">
          <input
            type="checkbox"
            role="switch"
            checked={enabled}
            disabled={Boolean(pending) || busy}
            onChange={(e) => setEnabled(e.target.checked)}
          />
          启用本地Qwen点评
        </label>
      </div>
      <p>可选的本地视觉补充。仅处理这里的 {imageIds.length} 个图片版本；不自动评分、裁剪或启动 Codex／DSH 复核。</p>
      {enabled && (
        <div className="review-request-setup">
          <CachePolicySelect value={cachePolicy} onChange={setCachePolicy} />
          {mode !== 'local' ? (
            <p className="model-warning">当前使用方式未启用本地Qwen。可在“模型与设置”切换为本地模型，也可直接跳过本项使用外部大模型。</p>
          ) : !ready ? (
            <p className="model-warning">Qwen文件或运行依赖尚未就绪，请到“模型与设置”检查。</p>
          ) : !worker ? (
            <p className="model-warning">处理引擎未连接，请先启动本地服务。</p>
          ) : null}
          <button
            className="primary"
            disabled={busy || Boolean(pending) || mode !== 'local' || !ready || !worker || !imageIds.length}
            onClick={start}
          >
            {pending ? 'Qwen任务进行中' : job ? '再次运行Qwen点评' : '只运行Qwen点评'}
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="field-error">
          {error}
        </p>
      )}
      {job && (
        <>
          <small>
            任务 {job.id} · 批次 {job.batch_id} · {labels[job.status] ?? job.status} · {new Date(job.created_at).toLocaleString()}
          </small>
          <TaskProgress progress={job.progress} />
          {pending && (
            <div className="action-row">
              {['queued', 'running'].includes(job.status) && (
                <button className="secondary" disabled={busy} onClick={() => control('pause')}>
                  暂停Qwen任务
                </button>
              )}
              {job.status === 'paused' && (
                <button className="secondary" disabled={busy} onClick={() => control('resume')}>
                  继续Qwen任务
                </button>
              )}
              {job.status !== 'cancelling' &&
                (confirmCancel ? (
                  <>
                    <button className="warn-solid" disabled={busy} onClick={() => control('cancel')}>
                      确认取消Qwen任务
                    </button>
                    <button className="secondary" disabled={busy} onClick={() => setConfirmCancel(false)}>
                      继续运行
                    </button>
                  </>
                ) : (
                  <button className="secondary" disabled={busy} onClick={() => setConfirmCancel(true)}>
                    取消Qwen任务
                  </button>
                ))}
            </div>
          )}
          {!!job.errors?.length && (
            <p className="model-warning">{job.errors.map((item: any) => (typeof item === 'string' ? item : item.message ?? JSON.stringify(item))).join('；')}</p>
          )}
          {results.map((result) => (
            <details key={result.image_id + result.id} open={imageIds.length === 1}>
              <summary>{result.name} · Qwen文字点评</summary>
              <small>
                原计算：{new Date(result.created_at).toLocaleString()} · {result.id}
              </small>
              <pre>{result.text}</pre>
            </details>
          ))}
          {!results.length && <p>尚无本任务已提交的点评结果；节点完成后显示，处理中可查看上面的逐图进度。</p>}
          {batchId && (
            <small>新点评追加到本批次。已经创建的外部复核仍沿用其冻结范围；需要引用新点评时，请在Qwen完成后发起新复核。</small>
          )}
        </>
      )}
      {!enabled && !pending && <small>未启用时不会自动运行Qwen；已有记录仍可查看。</small>}
    </section>
  );
}

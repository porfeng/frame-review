import { useCallback, useEffect, useRef, useState } from 'react';
import { Copy, Plus, RefreshCw, Send, Terminal, Trash2, X } from 'lucide-react';
import { api, errorMessage, formatReviewerModel } from './api';
import { useUI } from './i18n';
import { ReviewIdentity, ReviewEvidence } from './ReviewIntegrity';
import { ResultOrderSelect } from './ResultOrderSelect';
import { orderResults, verdictLabels, type ResultOrder } from './resultOrder';

type LocalAgent = {
  id: string;
  label: string;
  available: boolean;
  running?: boolean;
  kind?: 'cli' | 'desktop' | 'none';
  executable: string | null;
  supports_dispatch: boolean;
  supports_background: boolean;
  supports_focus?: boolean;
  description: string;
};

type AvailableContext = {
  total_images: number;
  scoped_to_batch?: boolean;
  scores: { available: boolean; photo_count: number; assessment_count: number; models: string[] };
  critiques: { available: boolean; photo_count: number; assessment_count: number };
  cross_batch?: {
    available: boolean;
    scores: { available: boolean; photo_count: number; assessment_count: number; models: string[] };
    critiques: { available: boolean; photo_count: number; assessment_count: number };
  };
};

export function ReviewRequestPanel({
  batchId,
  imageIds,
  defaultOpenSetup = false,
  localScoringRunning = false,
  onChanged,
}: {
  batchId?: string;
  imageIds?: string[];
  defaultOpenSetup?: boolean;
  localScoringRunning?: boolean;
  onChanged?: () => void;
}) {
  const { t, lang } = useUI();
  const [tasks, setTasks] = useState<any[]>([]);
  const [loadingTasks, setLoadingTasks] = useState(false);
  const [creating, setCreating] = useState(defaultOpenSetup);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Create-task form state
  const [batchName, setBatchName] = useState('');
  const [note, setNote] = useState('');
  const [choices, setChoices] = useState<any[]>([]);
  const [chosenBatch, setChosenBatch] = useState('');
  const [blindReview, setBlindReview] = useState(true);
  const [previewMode, setPreviewMode] = useState('standard');
  const [adaptiveDetails, setAdaptiveDetails] = useState(true);
  const [availableCtx, setAvailableCtx] = useState<AvailableContext | null>(null);
  const [includePriorScores, setIncludePriorScores] = useState(true);
  const [includePriorCritiques, setIncludePriorCritiques] = useState(true);
  const [includeCrossBatch, setIncludeCrossBatch] = useState(false);

  // Per-task UI controls
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [promptOpenId, setPromptOpenId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [resultOrder, setResultOrder] = useState<ResultOrder>('original');

  // Local Agent detection
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  const [detectingAgents, setDetectingAgents] = useState(false);
  const [selectedAgent, setSelectedAgent] = useState('');
  const [launchMode, setLaunchMode] = useState<'terminal' | 'background'>('terminal');

  const idsKey = imageIds?.join(',') ?? '';
  const isSingleFocus = !batchId && imageIds?.length === 1;
  const focusImageId = isSingleFocus ? imageIds![0] : null;
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const copyTimer = useRef<number | undefined>(undefined);
  const pollSig = useRef('');

  useEffect(() => () => {
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
  }, []);

  const loadAgents = useCallback(async () => {
    setDetectingAgents(true);
    try {
      const res = await api<{ agents: LocalAgent[] }>('/agents/detect');
      setAgents(res.agents ?? []);
      setSelectedAgent((curr) => {
        if (curr && res.agents?.some((a) => a.id === curr && a.available)) return curr;
        return (
          res.agents?.find((a) => a.supports_dispatch)?.id ??
          res.agents?.find((a) => a.running && a.available)?.id ??
          res.agents?.find((a) => a.available)?.id ??
          ''
        );
      });
    } catch {
      // ignore detection error
    } finally {
      setDetectingAgents(false);
    }
  }, []);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  const fetchTasks = useCallback(
    async (silent = false) => {
      const canQuery = Boolean(batchId || imageIds?.length);
      if (!canQuery) return;
      if (!silent) setLoadingTasks(true);
      try {
        const query = new URLSearchParams(batchId ? { batch_id: batchId } : { image_id: imageIds![0] });
        const rows: any[] = await api('/review-requests?' + query);
        // When opened for a multi-photo selection without batchId, filter to requests overlapping our chosen photos
        const targetSet = imageIds?.length ? new Set(imageIds) : null;
        const matchedRows =
          !batchId && targetSet && targetSet.size > 1
            ? rows.filter((r) => (r.image_ids ?? []).some((id: string) => targetSet.has(id)))
            : rows;
        const topRows = matchedRows.slice(0, 10);
        const details = (await Promise.all(topRows.map((r) => api('/review-requests/' + r.id).catch(() => null)))).filter(Boolean);
        setTasks(details);
        const sig = details.map((d: any) => `${d.id}:${d.status}:${d.progress?.completed}:${d.reviews?.length}`).join('|');
        if (pollSig.current && pollSig.current !== sig) {
          changed.current?.();
        }
        pollSig.current = sig;
      } catch (e) {
        if (!silent) setError(errorMessage(e));
      } finally {
        if (!silent) setLoadingTasks(false);
      }
    },
    [batchId, idsKey],
  );

  useEffect(() => {
    let live = true;
    setError('');
    setNotice('');
    setConfirmDeleteId(null);
    setPromptOpenId(null);
    setCreating(defaultOpenSetup);
    setChosenBatch('');
    setAvailableCtx(null);
    pollSig.current = '';
    void fetchTasks(false);

    if (batchId || imageIds?.length) {
      api('/review-requests/available-context', 'POST', {
        batch_id: batchId ?? null,
        image_ids: imageIds ?? [],
      })
        .then((ctx) => {
          if (!live) return;
          setAvailableCtx(ctx);
          setIncludePriorScores(Boolean(ctx?.scores?.available));
          setIncludePriorCritiques(Boolean(ctx?.critiques?.available));
          setIncludeCrossBatch(false);
        })
        .catch(() => {
          // ignore
        });
    }
    if (!batchId) {
      const batchParams = new URLSearchParams({ limit: '50', include_empty: 'false' });
      if (imageIds?.length) batchParams.set('image_ids', imageIds.join(','));
      api('/batches?' + batchParams)
        .then((v) => {
          if (!live) return;
          const matched = (v.items ?? []).filter((b: any) => b.images > 0);
          setChoices(matched);
          if (imageIds?.length && matched.length > 0) setChosenBatch(matched[0].id);
        })
        .catch(() => {
          // ignore
        });
    }
    return () => {
      live = false;
    };
  }, [batchId, idsKey, defaultOpenSetup, fetchTasks]);

  const hasPendingTask = tasks.some((item) => ['awaiting_agent', 'reviewing'].includes(item.status));

  useEffect(() => {
    if (!hasPendingTask) return;
    let inflight = false;
    const timer = window.setInterval(async () => {
      if (inflight || document.visibilityState !== 'visible') return;
      inflight = true;
      try {
        await fetchTasks(true);
      } finally {
        inflight = false;
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasPendingTask, fetchTasks]);

  const chosenAgentObj = agents.find((a) => a.id === selectedAgent);
  const availableAgents = agents.filter((a) => a.available);

  async function copyPrompt(task: any, shortOnly = true) {
    const text = shortOnly ? task?.short_instructions || task?.instructions : task?.instructions;
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(`${task.id}:${shortOnly ? 'short' : 'full'}`);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedId(null), 2600);
      return true;
    } catch {
      setPromptOpenId(task.id);
      setError(t('自动复制失败，请展开指令手动复制。', 'Clipboard copy failed. Please copy the prompt manually.'));
      return false;
    }
  }

  async function focusDesktopAgent(agent: LocalAgent, task: any) {
    const didCopy = await copyPrompt(task, true);
    try {
      const res = await api<{ focused: boolean; action: string; reason?: string }>('/agents/focus', 'POST', {
        agent_id: agent.id,
      });
      if (res.focused) {
        setNotice(
          res.action === 'launched'
            ? t(
                `已${didCopy ? '复制短指令并' : ''}启动 ${agent.label}，打开后按 Ctrl+V 回车即可接单。`,
                `${didCopy ? 'Copied short prompt & launched' : 'Launched'} ${agent.label}. Press Ctrl+V + Enter.`,
              )
            : t(
                `已${didCopy ? '复制短指令并' : ''}切换到 ${agent.label} 窗口，按 Ctrl+V 回车即可接单。`,
                `${didCopy ? 'Copied short prompt & switched' : 'Switched'} to ${agent.label}. Press Ctrl+V + Enter.`,
              ),
        );
      } else {
        setNotice(
          t(
            `已复制短指令，请手动切换到 ${agent.label} 按 Ctrl+V 发送。`,
            `Copied prompt. Switch to ${agent.label} and press Ctrl+V.`,
          ),
        );
      }
    } catch {
      if (didCopy) {
        setNotice(t(`已复制短指令，请切换到 ${agent.label} 按 Ctrl+V 回车发送。`, `Copied prompt; switch to ${agent.label} and press Ctrl+V.`));
      }
    }
  }

  async function dispatchTask(task: any, agentOverride?: LocalAgent) {
    const agent = agentOverride ?? agents.find((a) => a.id === (task.target_agent || selectedAgent)) ?? chosenAgentObj;
    if (!agent || !agent.supports_dispatch) return;
    setBusy(true);
    setError('');
    try {
      const effectiveMode = launchMode === 'background' && !agent.supports_background ? 'terminal' : launchMode;
      const res = await api(`/review-requests/${task.id}/dispatch`, 'POST', {
        agent_id: agent.id,
        launch_mode: effectiveMode,
      });
      setNotice(
        t(
          `已派发给 ${res.agent_label}（${effectiveMode === 'terminal' ? '新终端窗口' : '后台运行'}，PID ${res.pid}），等待接单…`,
          `Dispatched to ${res.agent_label} (${effectiveMode}, PID ${res.pid}).`,
        ),
      );
      await fetchTasks(true);
      changed.current?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function createTask(autoDispatchCli: boolean) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const created = await api('/review-requests', 'POST', {
        batch_id: batchId || chosenBatch || tasks[0]?.batch_id || null,
        batch_name: !batchId && !chosenBatch && !tasks[0]?.batch_id && batchName.trim() ? batchName.trim() : null,
        image_ids: imageIds ?? [],
        note,
        preview_mode: previewMode,
        adaptive_details: adaptiveDetails,
        blind_review: blindReview,
        language: lang,
        target_agent: selectedAgent || null,
        allow_parallel: true,
        include_prior_scores: availableCtx
          ? (availableCtx.scores.available && includePriorScores) || (Boolean(availableCtx.cross_batch?.scores?.available) && includeCrossBatch)
          : null,
        include_prior_critiques: availableCtx
          ? (availableCtx.critiques.available && includePriorCritiques) || (Boolean(availableCtx.cross_batch?.critiques?.available) && includeCrossBatch)
          : null,
        include_cross_batch: Boolean(availableCtx?.cross_batch?.available && includeCrossBatch),
      });
      const detail = await api('/review-requests/' + created.id);
      setTasks((prev) => [detail, ...prev.filter((item) => item.id !== detail.id)]);
      setCreating(false);
      changed.current?.();

      if (autoDispatchCli && chosenAgentObj?.supports_dispatch) {
        await dispatchTask(detail, chosenAgentObj);
      } else if (chosenAgentObj?.supports_focus) {
        await focusDesktopAgent(chosenAgentObj, detail);
      } else {
        await copyPrompt(detail, true);
        setNotice(t('任务已创建并复制短指令，粘贴发给任意视觉 Agent 即可接单。', 'Task created & short prompt copied.'));
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function cancelTask(taskId: string) {
    setBusy(true);
    setError('');
    try {
      await api(`/jobs/${taskId}/cancel`, 'POST');
      await fetchTasks(true);
      changed.current?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function deleteTask(taskId: string) {
    setBusy(true);
    setError('');
    try {
      await api(`/review-requests/${taskId}`, 'DELETE');
      setTasks((prev) => prev.filter((item) => item.id !== taskId));
      setConfirmDeleteId(null);
      if (promptOpenId === taskId) setPromptOpenId(null);
      setNotice(t('已删除该看图任务（原照片与本地评分不受影响）。', 'Review task deleted (originals & local scores kept).'));
      changed.current?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const taskStatusText = (task: any) => {
    const done = task.progress?.completed ?? 0;
    const total = task.progress?.total ?? task.image_ids?.length ?? 0;
    if (task.status === 'completed') return t(`已完成 ${done}/${total}`, `Done ${done}/${total}`);
    if (task.status === 'reviewing') return t(`看图中 ${done}/${total}`, `Reviewing ${done}/${total}`);
    if (task.status === 'awaiting_agent') return t(`等待接单 0/${total}`, `Awaiting 0/${total}`);
    if (task.status === 'partial_failed') return t(`部分完成 ${done}/${total}`, `Partial ${done}/${total}`);
    if (task.status === 'cancelled') return t('已取消', 'Cancelled');
    return task.status;
  };

  const taskDisplayTitle = (task: any) => {
    const firstReview = task.reviews?.[0];
    if (firstReview) return formatReviewerModel(firstReview.source, firstReview.reviewer_name, firstReview.model_label);
    if (task.progress?.agent) return formatReviewerModel(task.progress.agent);
    const meta = agents.find((a) => a.id === task.target_agent);
    if (meta) return meta.label;
    return t('外部视觉 Agent', 'External Vision Agent');
  };

  const pendingCount = tasks.filter((x) => ['awaiting_agent', 'reviewing'].includes(x.status)).length;
  const doneCount = tasks.filter((x) => ['completed', 'partial_failed'].includes(x.status)).length;

  return (
    <section className="review-request" aria-label={t('大模型看图任务', 'External Vision Agent Tasks')}>
      <div className="review-request-heading">
        <div>
          <h3>{t('大模型看图任务', 'Agent Vision Tasks')}</h3>
          {tasks.length > 0 && (
            <small className="tabular">
              {pendingCount > 0 ? t(`${pendingCount} 个进行中`, `${pendingCount} running`) : ''}
              {pendingCount > 0 && doneCount > 0 ? ' · ' : ''}
              {doneCount > 0 ? t(`${doneCount} 个已完成`, `${doneCount} done`) : ''}
              {pendingCount === 0 && doneCount === 0 ? t(`共 ${tasks.length} 条记录`, `${tasks.length} task(s)`) : ''}
            </small>
          )}
        </div>
        <button type="button" className={creating ? 'secondary' : 'primary'} disabled={busy} onClick={() => setCreating((v) => !v)}>
          {creating ? (
            <>
              <X size={14} />
              {t('收起', 'Close')}
            </>
          ) : (
            <>
              <Plus size={14} />
              {t('新建任务', 'New Task')}
            </>
          )}
        </button>
      </div>

      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="review-saved-note" role="status">
          {notice}
        </p>
      )}

      {creating && (
        <div className="review-create-card">
          {localScoringRunning && (
            <div className="dispatch-error-box" role="status" style={{ borderColor: 'rgba(234, 179, 8, 0.45)', background: 'rgba(234, 179, 8, 0.1)' }}>
              <strong>
                {t(
                  '本批次本地评分仍在运行中 · 评分完成后可发起复核',
                  'Local scoring is still running · Review unlocks automatically when done',
                )}
              </strong>
              <small style={{ display: 'block', marginTop: 4, color: 'var(--ink-soft)' }}>
                {t(
                  '当前选中的照片和下方参数已为你保留，等本地评分结束即可直接点击发起（这样 Agent 才能核对完整评分）。',
                  'Your selected photos & options are locked in; the submit button unlocks the moment local scoring finishes.',
                )}
              </small>
            </div>
          )}
          <div className="review-request-heading">
            <strong>
              {availableAgents.length > 0
                ? t(
                    `选择执行任务的 Agent / 模型（可用 ${availableAgents.length} 个）`,
                    `Choose Agent / Model (${availableAgents.length} available)`,
                  )
                : t(
                    '未检测到可直接启动的本机 Agent，仍可复制指令给 Codex / DSH / Antigravity',
                    'No auto-launch Agent detected — you can still copy the prompt to Codex / DSH / Antigravity',
                  )}
            </strong>
            <button type="button" className="text-btn" disabled={detectingAgents} onClick={() => void loadAgents()}>
              <RefreshCw size={12} className={detectingAgents ? 'spin' : ''} />
              {t('重新检测', 'Rescan')}
            </button>
          </div>
          <div className="agent-list">
            {agents.map((agent) => {
              const isSelected = selectedAgent === agent.id;
              return (
                <button
                  type="button"
                  key={agent.id}
                  className={`agent-card ${agent.available ? 'available' : 'unavailable'} ${isSelected ? 'selected' : ''}`}
                  disabled={!agent.available}
                  title={agent.executable ?? agent.description}
                  onClick={() => setSelectedAgent(agent.id)}
                >
                  <b>
                    <i className="dot" />
                    {agent.label}
                  </b>
                  <small>
                    {!agent.available
                      ? t('未检测到', 'Not found')
                      : agent.supports_dispatch
                        ? t('CLI · 自动开终端运行', 'CLI · Auto-launch terminal')
                        : agent.running
                          ? t('桌面端运行中 · 复制并切窗', 'Desktop running · Copy & switch')
                          : t('桌面端已安装 · 复制并打开', 'Desktop installed · Copy & open')}
                  </small>
                </button>
              );
            })}
          </div>

          {!batchId && !chosenBatch && !tasks[0]?.batch_id && (
            <label>
              {t('项目名称（可选）', 'Project Name (optional)')}
              <input
                type="text"
                maxLength={160}
                value={batchName}
                onChange={(e) => setBatchName(e.target.value)}
                placeholder={t('例如：镰仓胶片精选 · 第一轮（留空则默认命名）', 'e.g., Japan Film Roll #1')}
              />
            </label>
          )}
          {chosenAgentObj?.supports_dispatch && (
            <label>
              {t('CLI 运行方式', 'CLI Launch Mode')}
              <select value={launchMode} onChange={(e) => setLaunchMode(e.target.value as 'terminal' | 'background')}>
                <option value="terminal">{t('打开终端窗口运行（自动填入指令）', 'Open terminal window (auto-runs prompt)')}</option>
                {chosenAgentObj.supports_background && (
                  <option value="background">{t('后台静默运行（日志写入 runtime/logs）', 'Run in background')}</option>
                )}
              </select>
            </label>
          )}

          {availableCtx && (availableCtx.scores.available || availableCtx.critiques.available || availableCtx.cross_batch?.available) ? (
            <div className="prior-context-box">
              <small className="prior-context-title">
                {availableCtx.scoped_to_batch
                  ? t('第二阶段核对本项目的前置结果（默认只用本项目，不混入其他项目）：', 'Prior results in THIS project to unlock in Stage 2:')
                  : t('第二阶段允许核对的前置结果（有则可选，无则不可选）：', 'Prior results to unlock in Stage 2:')}
              </small>
              <label className={`check-label ${!availableCtx.scores.available ? 'is-disabled' : ''}`}>
                <input
                  type="checkbox"
                  checked={availableCtx.scores.available && includePriorScores}
                  disabled={!availableCtx.scores.available}
                  onChange={(e) => setIncludePriorScores(e.target.checked)}
                />
                {availableCtx.scores.available
                  ? t(
                      `参考本项目本地评分（${availableCtx.scores.photo_count}/${availableCtx.total_images} 张有分：${availableCtx.scores.models.join(' · ')}）`,
                      `Include project local scores (${availableCtx.scores.photo_count}/${availableCtx.total_images}: ${availableCtx.scores.models.join(' · ')})`,
                    )
                  : t('参考本项目本地评分（本项目暂无评分，不可选）', 'Include project local scores (none in this project)')}
              </label>
              <label className={`check-label ${!availableCtx.critiques.available ? 'is-disabled' : ''}`}>
                <input
                  type="checkbox"
                  checked={availableCtx.critiques.available && includePriorCritiques}
                  disabled={!availableCtx.critiques.available}
                  onChange={(e) => setIncludePriorCritiques(e.target.checked)}
                />
                {availableCtx.critiques.available
                  ? t(
                      `参考本项目 Qwen 文字评语（${availableCtx.critiques.photo_count}/${availableCtx.total_images} 张有评语）`,
                      `Include project Qwen critiques (${availableCtx.critiques.photo_count}/${availableCtx.total_images})`,
                    )
                  : t('参考本项目 Qwen 文字评语（本项目暂无评语，不可选）', 'Include project Qwen critiques (none in this project)')}
              </label>
              {availableCtx.cross_batch?.available && (
                <label className="check-label" style={{ marginTop: 4, paddingTop: 6, borderTop: '1px dashed var(--line)' }}>
                  <input
                    type="checkbox"
                    checked={includeCrossBatch}
                    onChange={(e) => setIncludeCrossBatch(e.target.checked)}
                  />
                  {t(
                    `额外引入其他项目的历史评分/评语（跨项目 · ${availableCtx.cross_batch.scores.photo_count || availableCtx.cross_batch.critiques.photo_count} 张${availableCtx.cross_batch.scores.models.length ? `：${availableCtx.cross_batch.scores.models.join(' · ')}` : ''}，默认关闭）`,
                    `Also include cross-project history (${availableCtx.cross_batch.scores.photo_count || availableCtx.cross_batch.critiques.photo_count} photo(s), off by default)`,
                  )}
                </label>
              )}
            </div>
          ) : null}

          <details className="batch-others-drawer" style={{ marginTop: 0 }}>
            <summary>
              {t(
                `高级选项（${blindReview ? '两阶段盲评' : '非盲评'} · ${previewMode === 'quick' ? '1024px' : previewMode === 'detail' ? '2048px' : '1536px'}${note ? ' · 已填备注' : ''}）`,
                `Options (${blindReview ? 'Blind' : 'Direct'} · ${previewMode})`,
              )}
            </summary>
            <div className="review-request-setup" style={{ marginTop: 8 }}>
              {!batchId && choices.length > 0 && (
                <label>
                  {t('归属项目批次', 'Attach to Batch')}
                  <select value={chosenBatch} onChange={(e) => setChosenBatch(e.target.value)}>
                    {choices.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}（{b.images} {t('张', 'imgs')}）
                      </option>
                    ))}
                    <option value="">{t('新建独立看图批次', 'Create standalone review batch')}</option>
                  </select>
                </label>
              )}
              <label className="check-label">
                <input type="checkbox" checked={blindReview} onChange={(e) => setBlindReview(e.target.checked)} />
                {t('先独立看图封存观察，再解锁模型意见（推荐）', 'Blind first-look before revealing scores (recommended)')}
              </label>
              <label>
                {t('整图看图尺寸', 'Preview Max Edge')}
                <select value={previewMode} onChange={(e) => setPreviewMode(e.target.value)}>
                  <option value="quick">{t('快速 · 1024px', 'Quick · 1024px')}</option>
                  <option value="standard">{t('正式复核 · 1536px（推荐）', 'Standard · 1536px')}</option>
                  <option value="detail">{t('复杂画面 · 2048px', 'Detail · 2048px')}</option>
                </select>
              </label>
              <label className="check-label">
                <input type="checkbox" checked={adaptiveDetails} onChange={(e) => setAdaptiveDetails(e.target.checked)} />
                {t('遇到细节疑点时允许追加高清整图或 1:1 局部', 'Allow 2048px / 1:1 detail regions when needed')}
              </label>
              <label>
                {t('重点看什么（可选）', 'Focus / Notes (optional)')}
                <textarea
                  value={note}
                  maxLength={1500}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={t('例如：核对评分依据，指出最值得保留的 2 张', 'e.g., verify scores, pick top 2 keepers')}
                />
              </label>
            </div>
          </details>

          <div className="action-row">
            {chosenAgentObj?.supports_dispatch ? (
              <>
                <button type="button" className="primary" disabled={busy || localScoringRunning} onClick={() => void createTask(true)}>
                  <Terminal size={14} />
                  {localScoringRunning
                    ? t('等待本批本地评分完成后可复核…', 'Waiting for local scoring to finish…')
                    : busy
                      ? t('正在创建并启动…', 'Launching…')
                      : t(`创建任务并派发给 ${chosenAgentObj.label}`, `Create & Run on ${chosenAgentObj.label}`)}
                </button>
                <button type="button" className="secondary" disabled={busy || localScoringRunning} onClick={() => void createTask(false)}>
                  {t('只创建并复制指令', 'Create & Copy Only')}
                </button>
              </>
            ) : (
              <button type="button" className="primary" disabled={busy || localScoringRunning} onClick={() => void createTask(false)}>
                <Send size={14} />
                {localScoringRunning
                  ? t('等待本批本地评分完成后可复核…', 'Waiting for local scoring to finish…')
                  : busy
                    ? t('正在创建…', 'Creating…')
                    : chosenAgentObj?.supports_focus
                      ? chosenAgentObj.running
                        ? t(`创建任务、复制并切换到 ${chosenAgentObj.label}`, `Create, Copy & Switch to ${chosenAgentObj.label}`)
                        : t(`创建任务、复制并打开 ${chosenAgentObj.label}`, `Create, Copy & Open ${chosenAgentObj.label}`)
                      : t('创建任务并复制短指令（发给 Codex / DSH）', 'Create Task & Copy Short Prompt')}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Clean Task List */}
      {loadingTasks && tasks.length === 0 ? (
        <p className="modal-note">{t('正在加载任务列表…', 'Loading tasks…')}</p>
      ) : tasks.length === 0 && !creating ? (
        <p className="modal-note">
          {t(
            '还没有看图任务。点击右上角「+ 新建任务」选择任意本机 Agent/模型开跑，支持同时建多个任务并行盲评。',
            'No Agent review tasks yet. Click "+ New Task" to pick a model and launch (multiple tasks can run in parallel).',
          )}
        </p>
      ) : (
        <div className="review-task-list">
          {!isSingleFocus && tasks.some((tk) => tk.reviews?.length > 0) && (
            <ResultOrderSelect value={resultOrder} onChange={setResultOrder} scores={false} label={t('逐图结论顺序', 'Result Order')} />
          )}
          {tasks.map((task) => {
            const isPending = ['awaiting_agent', 'reviewing'].includes(task.status);
            const done = task.progress?.completed ?? 0;
            const total = task.progress?.total ?? task.image_ids?.length ?? 1;
            const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
            const targetMeta = agents.find((a) => a.id === task.target_agent);
            const title = taskDisplayTitle(task);
            const shortCopied = copiedId === `${task.id}:short`;
            const fullCopied = copiedId === `${task.id}:full`;

            return (
              <article key={task.id} className={`review-task-card status-${task.status}`}>
                <div className="review-task-head">
                  <div className="review-task-title">
                    <span className={`task-dot ${task.status}`} />
                    <b>{title}</b>
                    <span className={`state-badge ${task.status}`}>{taskStatusText(task)}</span>
                  </div>
                  <div className="review-task-quick">
                    {isPending && targetMeta?.supports_focus && (
                      <button
                        type="button"
                        className="chip-btn active"
                        disabled={busy}
                        title={t(`复制一句话短指令并切换到 ${targetMeta.label}`, `Copy & switch to ${targetMeta.label}`)}
                        onClick={() => void focusDesktopAgent(targetMeta, task)}
                      >
                        <Send size={12} />
                        {t('复制并切窗', 'Copy & Switch')}
                      </button>
                    )}
                    {isPending && targetMeta?.supports_dispatch && (
                      <button
                        type="button"
                        className="chip-btn active"
                        disabled={busy}
                        onClick={() => void dispatchTask(task, targetMeta)}
                      >
                        <Terminal size={12} />
                        {t('终端派发', 'Launch CLI')}
                      </button>
                    )}
                    {isPending && (
                      <button
                        type="button"
                        className="chip-btn"
                        disabled={busy}
                        title={t('复制一句话短指令', 'Copy 1-line prompt')}
                        onClick={() => void copyPrompt(task, true)}
                      >
                        <Copy size={12} />
                        {shortCopied ? t('已复制 ✓', 'Copied ✓') : t('短指令', 'Prompt')}
                      </button>
                    )}
                    {isPending && (
                      <button
                        type="button"
                        className="chip-btn"
                        disabled={busy}
                        onClick={() => void cancelTask(task.id)}
                      >
                        {t('取消', 'Cancel')}
                      </button>
                    )}
                    {confirmDeleteId === task.id ? (
                      <>
                        <button type="button" className="chip-btn danger-chip" disabled={busy} onClick={() => void deleteTask(task.id)}>
                          {t('确认删除', 'Confirm')}
                        </button>
                        <button type="button" className="chip-btn" disabled={busy} onClick={() => setConfirmDeleteId(null)}>
                          {t('取消', 'Keep')}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="icon-btn task-delete-btn"
                        disabled={busy}
                        title={t('删除此任务及对应 LLM 评价（不删原图和本地评分）', 'Delete task & its LLM review (keeps originals & local scores)')}
                        aria-label={t('删除任务', 'Delete task')}
                        onClick={() => setConfirmDeleteId(task.id)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>

                {isPending && (
                  <div className="review-task-progress">
                    <div className="review-task-bar">
                      <span style={{ width: `${pct}%` }} />
                    </div>
                    <small>
                      {task.id} · {task.progress?.message || t('等待 Agent 接单…', 'Waiting for Agent…')}
                      {' · '}
                      <button
                        type="button"
                        className="text-btn"
                        style={{ display: 'inline', padding: 0, fontSize: 11 }}
                        onClick={() => setPromptOpenId(promptOpenId === task.id ? null : task.id)}
                      >
                        {promptOpenId === task.id ? t('收起完整指令', 'Hide prompt') : t('查看/复制完整指令', 'Full prompt')}
                      </button>
                    </small>
                  </div>
                )}

                {task.dispatch_error && isPending && (
                  <div className="dispatch-error-box" role="alert">
                    <strong>
                      {t(
                        `CLI 退出异常（退出码 ${task.dispatch_error.exit_code}）`,
                        `CLI exited abnormally (${task.dispatch_error.exit_code})`,
                      )}
                    </strong>
                    {task.dispatch_error.tail && <pre>{task.dispatch_error.tail}</pre>}
                  </div>
                )}

                {promptOpenId === task.id && (
                  <div className="review-task-prompt-box">
                    <div className="action-row" style={{ marginBottom: 6 }}>
                      <button type="button" className="secondary" onClick={() => void copyPrompt(task, false)}>
                        {fullCopied ? t('完整指令已复制 ✓', 'Full Prompt Copied ✓') : t('复制完整指令', 'Copy Full Prompt')}
                      </button>
                    </div>
                    <textarea
                      className="review-instructions"
                      readOnly
                      value={task.instructions}
                      onFocus={(e) => e.currentTarget.select()}
                    />
                  </div>
                )}

                {(task.reviews ?? []).map((review: any) => {
                  const reqImages = task.images ?? [];
                  const modelName = formatReviewerModel(review.source, review.reviewer_name, review.model_label);
                  const orderedItems = orderResults<any>(review.items, resultOrder, (item) => ({
                    ...item,
                    name: reqImages.find((image: any) => image.id === item.image_id)?.name ?? item.image_id,
                  }));
                  const focusedItems = focusImageId ? orderedItems.filter((it: any) => it.image_id === focusImageId) : orderedItems;
                  const otherItems = focusImageId ? orderedItems.filter((it: any) => it.image_id !== focusImageId) : [];
                  if (focusImageId && focusedItems.length === 0) return null;

                  const renderItem = (item: any, showPhotoName: boolean) => {
                    const verdictText = verdictLabels[item.verdict] ?? t('待复核', 'Pending');
                    const photoName = reqImages.find((i: any) => i.id === item.image_id)?.name ?? item.image_id;
                    return (
                      <details key={item.image_id} className={`detail-llm-dropdown v-${item.verdict || 'pending'}`}>
                        <summary>
                          <span className="review-model-badge">✦ {modelName}</span>
                          {showPhotoName && <span className="detail-llm-photo">{photoName}</span>}
                          <span className="detail-llm-verdict">{verdictText}</span>
                        </summary>
                        <div className="detail-llm-body">
                          <ReviewIdentity review={review} />
                          <small>
                            {new Date(review.created_at).toLocaleString()} ·{' '}
                            {item.saw_images ? t('已声明看图', 'Viewed') : t('未看图，待复核', 'Unviewed')}
                          </small>
                          <ReviewEvidence item={item} />
                          <p>{item.observation}</p>
                          <p>{t('评分复核', 'Score check')}：{item.score_review || t('未提供', 'N/A')}</p>
                          <p>{t('模型分歧', 'Conflicts')}：{item.conflicts || t('未提供', 'N/A')}</p>
                          <p>{t('建议', 'Recommendation')}：{item.recommendation || t('待复核', 'Pending')}</p>
                          <small>
                            {t('证据范围', 'Scope')}：{item.evidence_scope} · {t('置信度', 'Confidence')}：{item.confidence}
                          </small>
                        </div>
                      </details>
                    );
                  };

                  const keepCnt = orderedItems.filter((it: any) => it.verdict === 'keep').length;
                  const compareCnt = orderedItems.filter((it: any) => it.verdict === 'compare').length;
                  const skipCnt = orderedItems.filter((it: any) => it.verdict === 'skip').length;
                  const verdictSummary = [
                    keepCnt ? t(`${keepCnt} 保留`, `${keepCnt} keep`) : '',
                    compareCnt ? t(`${compareCnt} 比较`, `${compareCnt} compare`) : '',
                    skipCnt ? t(`${skipCnt} 暂不入选`, `${skipCnt} skip`) : '',
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  if (focusImageId) {
                    return (
                      <div className="review-task-results" key={review.id}>
                        {focusedItems.map((item: any) => renderItem(item, false))}
                        {otherItems.length > 0 && (
                          <details className="batch-others-drawer" style={{ marginTop: 4 }}>
                            <summary>
                              {t(`查看同批其余 ${otherItems.length} 张评价`, `Show ${otherItems.length} other photo(s) in batch`)}
                            </summary>
                            {review.summary && <pre>{review.summary}</pre>}
                            {otherItems.map((item: any) => renderItem(item, true))}
                          </details>
                        )}
                      </div>
                    );
                  }

                  return (
                    <details className="task-model-collapse" key={review.id}>
                      <summary>
                        <span className="review-model-badge">✦ {modelName}</span>
                        <span className="task-model-summary-text">
                          {verdictSummary || t(`展开 ${orderedItems.length} 张评价`, `Show ${orderedItems.length} photo reviews`)}
                        </span>
                      </summary>
                      <div className="review-task-results">
                        {review.summary && (
                          <details className="batch-others-drawer" style={{ marginTop: 0 }}>
                            <summary>{t('展开本任务总体摘要', 'Task Summary')}</summary>
                            <pre>{review.summary}</pre>
                          </details>
                        )}
                        {orderedItems.map((item: any) => renderItem(item, true))}
                      </div>
                    </details>
                  );
                })}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

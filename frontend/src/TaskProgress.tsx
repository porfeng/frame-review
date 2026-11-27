import { useEffect, useState } from 'react';

const liveStates = new Set(['running', 'reviewing', 'awaiting_agent', 'pausing', 'cancelling']);

export function TaskProgress({ progress }: { progress: any }) {
  const live = Boolean(progress && liveStates.has(progress.status));
  const serverElapsed = typeof progress?.elapsed_seconds === 'number' ? progress.elapsed_seconds : 0;
  const progressSignature = progress
    ? `${progress.status}|${progress.phase_label}|${progress.completed}|${progress.total}|${serverElapsed}|${progress.last_update ?? ''}`
    : '';
  const [extraSeconds, setExtraSeconds] = useState(0);

  useEffect(() => {
    setExtraSeconds(0);
    if (!live) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setExtraSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [live, progressSignature]);

  if (!progress) return null;

  const seconds = serverElapsed + (live ? extraSeconds : 0);
  const elapsed = seconds >= 60 ? `${Math.floor(seconds / 60)}分${seconds % 60}秒` : `${seconds}秒`;
  const pct = Math.max(0, Math.min(100, Number(progress.overall_percent ?? 0)));

  return (
    <div className={`task-progress ${live ? 'is-live' : ''}`}>
      <p className="task-phase">
        <strong>{progress.phase_label}</strong>
        {progress.node_label && <span> · {progress.node_label}</span>}
        <span className="task-pct">{pct.toFixed(0)}%</span>
      </p>
      <div
        className="job-track"
        role="progressbar"
        aria-label={progress.external ? '已保存视觉复核比例' : '按节点和图片计的处理进度'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
      >
        <i style={{ width: `${pct}%` }} />
      </div>
      <p>
        {progress.external ? '已保存逐图视觉结论' : '当前节点已处理'}：{progress.completed}/{progress.total || '待确定'} {progress.unit}
        {!progress.external && (
          <span>
            {' '}
            · 已结束节点 {progress.nodes_finished}/{progress.nodes_total}
          </span>
        )}
        {' '}· 已用时 <span className="tabular">{elapsed}</span>
      </p>
      {progress.image_name && (
        <p>
          当前图片：<b>{progress.image_name}</b>
        </p>
      )}
      {progress.message && <p>{progress.message}</p>}
      {progress.external && (
        <small>
          {progress.agent ? `${progress.agent} · 自报已看 ${progress.viewed} 个版本` : '尚未有Agent接单'} · 最近回报：
          {progress.last_update ? new Date(progress.last_update).toLocaleTimeString() : '无'}；看图声明由Agent自报。
        </small>
      )}
      {live && progress.seconds_since_update > 90 && (
        <small>暂未收到新的阶段回报；加载或单张推理期间，数量可能暂时不变。耗时不是剩余时间预测。</small>
      )}
    </div>
  );
}

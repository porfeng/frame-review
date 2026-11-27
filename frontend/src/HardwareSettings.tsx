import { useEffect, useRef, useState } from 'react';
import { api, errorMessage, type Job } from './api';
import { TaskProgress } from './TaskProgress';

const names: Record<string, string> = {
  qwen: 'Qwen文字点评（推荐）',
  qinsight: 'Q-Insight技术诊断（可选）',
  topiq_nr: 'TOPIQ画质',
  qrealign: 'Mini审美',
  aesthetic_predictor: 'AP V2.5审美（可选）',
  framelite: 'FrameLite裁剪',
};

const activeCalibrationStates = ['queued', 'running', 'pausing', 'cancelling'];

export function HardwareSettings({ models, onChanged }: { models: any[]; onChanged: () => Promise<void> }) {
  const [status, setStatus] = useState<any>(null);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [selected, setSelected] = useState(['qwen', 'topiq_nr', 'qrealign', 'framelite']);
  const [preference, setPreference] = useState('stable');
  const [job, setJob] = useState<Job | null>(null);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  useEffect(() => {
    let live = true;
    api('/hardware')
      .then((v) => {
        if (live) {
          setStatus(v);
          setJob(v.configuration_job);
        }
      })
      .catch((e) => {
        if (live) setError(errorMessage(e));
      });
    return () => {
      live = false;
    };
  }, []);

  const jobId = job?.id;
  const pending = Boolean(job && activeCalibrationStates.includes(job.status));

  useEffect(() => {
    if (!jobId || !pending) return;
    let live = true;
    let inflight = false;
    const timer = window.setInterval(async () => {
      if (inflight) return;
      inflight = true;
      try {
        const next = await api<Job>('/jobs/' + jobId);
        if (!live) return;
        setError('');
        setJob(next);
        if (!activeCalibrationStates.includes(next.status)) {
          setStatus(await api('/hardware'));
          await changed.current();
        }
      } catch (e) {
        if (live) setError('刷新测试进度失败（将继续重试）：' + errorMessage(e));
      } finally {
        inflight = false;
      }
    }, 2500);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [jobId, pending]);

  const readySelected = selected.filter((id) => models.find((m) => m.id === id)?.state === 'ready_to_validate');

  async function start() {
    if (!readySelected.length) return;
    setWorking(true);
    setError('');
    try {
      setJob(await api('/hardware/configure', 'POST', { models: readySelected, preference }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setWorking(false);
    }
  }

  async function toggle() {
    setWorking(true);
    setError('');
    try {
      await api('/settings', 'PATCH', { hardware_auto_enabled: !status.enabled });
      setStatus(await api('/hardware'));
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setWorking(false);
    }
  }

  return (
    <section className="settings-panel" aria-labelledby="hardware-heading">
      <h2 id="hardware-heading">为这台电脑自动配置</h2>
      <p>程序检测硬件，逐个模型短测后保存。Qwen优先推荐；Q-Insight是通常更慢的补充诊断。测试不产生照片评分，不下载模型。</p>
      {status && (
        <div className="usage-guidance">
          <strong>
            {status.hardware.gpus
              .map(
                (g: any) =>
                  `${g.name} · 总显存 ${(g.total_mb / 1024).toFixed(1)} GB，可用 ${(g.free_mb / 1024).toFixed(1)} GB`,
              )
              .join('；') || '未检测到NVIDIA显卡，可使用CPU精简或外部Agent模式'}
          </strong>
          <p>
            内存：{status.hardware.memory ? `${Math.round(status.hardware.memory.total_mb / 1024)} GB` : '未识别'}。当前：
            {status.enabled ? '采用有效的本机配置；失效项沿用手动配置并需重新测试' : '使用手动配置'}。显存可用量是检测时快照，加载时会重新分配。
          </p>
        </div>
      )}
      <div className="settings-form">
        <label>
          配置偏好
          <select value={preference} disabled={working || pending} onChange={(e) => setPreference(e.target.value)}>
            <option value="stable">稳定优先（推荐）</option>
            <option value="speed">速度优先（预留更少显存）</option>
          </select>
        </label>
      </div>
      <fieldset disabled={working || pending} className="hardware-models">
        <legend>选择需要验证的模型</legend>
        {Object.entries(names).map(([id, label]) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={readySelected.includes(id)}
              disabled={models.find((m) => m.id === id)?.state !== 'ready_to_validate'}
              onChange={(e) => setSelected((v) => (e.target.checked ? [...v, id] : v.filter((k) => k !== id)))}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <p>短测使用1536像素合成图；文字模型最多生成128 token。通过不代表所有大图、双图或长输出都不会超限。临时内存不足只调整本次运行，不覆盖保存配置。</p>
      <div className="action-row">
        <button className="primary" disabled={working || pending || !readySelected.length} onClick={start}>
          检测、短测并保存
        </button>
        {status && (
          <button
            className="secondary"
            disabled={working || pending || (!status.enabled && !Object.values(status.profiles).some((r: any) => r.valid))}
            onClick={toggle}
          >
            {status.enabled ? '切回手动设置' : '采用已验证配置'}
          </button>
        )}
        {pending && job && (
          <button
            className="secondary"
            onClick={async () => {
              try {
                await api(`/jobs/${job.id}/cancel`, 'POST');
                setJob(await api('/jobs/' + job.id));
              } catch (e) {
                setError(errorMessage(e));
              }
            }}
          >
            停止测试
          </button>
        )}
      </div>
      {job && (
        <p role="status">
          {pending
            ? `测试中：${job.completed}/${job.total}，模型加载可能需要数十秒`
            : job.status === 'completed'
              ? '测试完成，成功项已保存'
              : `测试结束：${job.status}；失败项未覆盖原配置`}
        </p>
      )}
      {job && pending && <TaskProgress progress={job.progress} />}
      {error && (
        <p className="field-error" role="alert">
          {error}
        </p>
      )}
      {status && Object.keys(status.profiles).length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>模型</th>
                <th>本机记录</th>
                <th>配置</th>
                <th>短测耗时</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(status.profiles).map(([id, r]: [string, any]) => (
                <tr key={id}>
                  <td>{names[id] ?? id}</td>
                  <td>{r.valid ? '验证通过' : '环境已变化，需重测'}</td>
                  <td>{r.profile.gpu_layers === 'auto' ? `自动分配，预留${r.profile.fit_target_mb} MiB` : r.profile.device}</td>
                  <td className="tabular">{r.seconds}秒</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {status &&
        Object.entries(status.last_results ?? {})
          .filter(([, r]: [string, any]) => !r.success)
          .map(([id, r]: [string, any]) => (
            <p className="model-warning" key={id}>
              {names[id]}：{r.error}
            </p>
          ))}
    </section>
  );
}

export type UsageMode={id:string;label:string;description:string;default_preset:string;allowed_models:string[]};

export function UsageModes({modes,current,busy,onApply}:{modes:UsageMode[];current:string;busy:boolean;onApply:(mode:UsageMode)=>void}){
  return <section className="settings-panel usage-modes" aria-labelledby="usage-heading">
    <h2 id="usage-heading">选择使用方式</h2>
    <p>选择保存在本项目，影响连接这个服务的所有页面和Agent；不同电脑可各自选择。不会运行任务或下载模型，本地显卡配置保留。</p>
    <div className="usage-options">{modes.map(mode=><button type="button" key={mode.id} className={current===mode.id?'usage-option active':'usage-option'} aria-pressed={current===mode.id} disabled={busy||current===mode.id} onClick={()=>onApply(mode)}>
      <strong>{mode.label}{current===mode.id?' · 当前':''}</strong><span>{mode.description}</span>
    </button>)}</div>
    {current==='external'?<div className="usage-guidance"><b>通过外部Agent完成看图评审</b><ol><li>导入照片，可先生成一份未评分的报告。</li><li>在Codex或其他有视觉工具的Agent中调用审片Skill，实际打开图片。</li><li>保存复核结论后重新导出报告。没有运行的专业模型分数保持为空。</li></ol><p>本机接口与Skills可复用；其他Harness的自动加载方式需按宿主配置。程序内直接调用云端模型API尚未接入。</p></div>:current==='cpu'?<p className="usage-guidance">默认只运行TOPIQ画质评分；Mini审美和FrameLite仍需本地权重及足够内存，建议先试几张。Qwen、Q-Insight和Lite/Pro在此模式关闭。尚未在普通CPU电脑上测速，不承诺处理时长。</p>:<p className="usage-guidance">按需选用已准备的本地模型。较旧显卡的兼容性需要实测；最终强视觉复核仍由外部Agent按需执行。</p>}
  </section>
}

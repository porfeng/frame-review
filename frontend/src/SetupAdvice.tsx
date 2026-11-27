import {useEffect,useState} from 'react';
import {api} from './api';
import {type UsageMode} from './UsageModes';

export function SetupAdvice({current,modes,busy,onApply,detailed=false,refreshKey=0}:{current:string;modes:UsageMode[];busy:boolean;onApply:(mode:UsageMode)=>void;detailed?:boolean;refreshKey?:number}){
  const [advice,setAdvice]=useState<any>(null),[dismissed,setDismissed]=useState(false),[error,setError]=useState('');
  useEffect(()=>{let live=true;setError('');api('/setup-advice'+(refreshKey?'?refresh=true':'')).then(value=>{if(!live)return;setAdvice(value);try{setDismissed(localStorage.getItem('frame-setup-'+value.id+'-'+current)==='dismissed')}catch{setDismissed(false)}}).catch(e=>{if(live){setAdvice(null);setError(String(e))}});return()=>{live=false}},[current,detailed,refreshKey]);
  if(!advice)return detailed&&error?<p className="model-warning" role="alert">配置建议暂时不可用：{error}。仍可手动选择使用方式。</p>:null;
  const target=modes.find(mode=>mode.id===advice.recommended_mode);
  if(!detailed&&(dismissed||advice.recommended_mode===current))return null;
  function dismiss(){setDismissed(true);try{localStorage.setItem('frame-setup-'+advice.id+'-'+current,'dismissed')}catch{/* The suggestion remains dismissible without browser storage. */}}
  return <section className="settings-panel setup-advice" aria-label="本机使用建议">
    <h2>本机使用建议</h2><p>{advice.message}</p>
    {(!detailed||target?.id!==current)&&<div className="action-row">{target&&target.id!==current&&<button className="primary" disabled={busy} onClick={()=>onApply(target)}>切换为{target.label}</button>}{!detailed&&<button className="secondary" onClick={dismiss}>保留当前方式</button>}</div>}
    {detailed?<><p>{advice.configuration_scope}</p><p>可短测的本地模型：{advice.model_capabilities.filter((row:any)=>row.ready_to_test).map((row:any)=>row.label).join('、')||'暂无'}。是否运行仍由你选择。</p><details><summary>检测依据与限制</summary><p>{advice.hardware.gpus.map((gpu:any)=>`${gpu.name}，总显存${(gpu.total_mb/1024).toFixed(1)}GB`).join('；')||'当前未检出支持的NVIDIA GPU'}；内存{advice.hardware.memory?`${Math.round(advice.hardware.memory.total_mb/1024)}GB`:'未识别'}。</p>{advice.hardware.detection_error&&<p>显卡检测未完成：{advice.hardware.detection_error}。建议可手动调整。</p>}{advice.limitations.map((line:string)=><p key={line}>{line}</p>)}</details></>:<p className="modal-note">只在你点击后保存选择。也可在“模型与设置”选择CPU精简或本地模型；此建议不会启动任务。</p>}
  </section>
}

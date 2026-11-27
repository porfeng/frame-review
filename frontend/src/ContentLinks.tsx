import {useState} from 'react';
import {api,errorMessage} from './api';
export function ContentLinks({imageId}:{imageId:string}){
  const [data,setData]=useState<any>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  async function load(){if(data||busy)return;setBusy(true);try{setData(await api('/assets/'+imageId+'/content'))}catch(e){setError(errorMessage(e))}finally{setBusy(false)}}
  return <details className="content-links" onToggle={e=>{if(e.currentTarget.open)load()}}><summary>相同内容与文件位置</summary>
    {busy&&<p>正在读取内容关联…</p>}{error&&<p role="alert">{error}</p>}
    {data&&<><small>内容标识：{data.content_id}</small><p>{data.note}</p><b>关联的 {data.assets.length} 个图片记录</b>
      {data.assets.map((a:any)=><p key={a.id}><a href={`/api/assets/${a.id}/view?max_edge=1536`} target="_blank" rel="noreferrer">{a.name}</a><small>{a.id}{a.id===imageId?' · 当前记录':''}{a.parent_id?' · 有独立父版本':''}</small></p>)}
      <b>已登记文件位置</b>{data.locations.map((a:any)=><p key={a.path}>{a.exists?'文件存在（读取时校验）':'路径已丢失'}<small>{a.path}</small></p>)}
    </>}
  </details>
}

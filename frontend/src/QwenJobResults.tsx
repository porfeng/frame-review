import {useEffect,useState} from 'react';
import {api,type Job} from './api';

const qwenTasks=new Set(['detailed_aesthetics','crop_explanation']);
export function hasQwenReview(job:Job){
  return Boolean(job.plan?.nodes.some(node=>qwenTasks.has(node.type)));
}
type Result={id:string;image_id:string;name:string;task:string;text:string;created_at:string;used_at?:string};

export function QwenJobResults({job}:{job:Job}){
  const [results,setResults]=useState<Result[]>([]),[loading,setLoading]=useState(false),[error,setError]=useState('');
  const qwenIds=job.plan?.nodes.filter(node=>qwenTasks.has(node.type)).map(node=>node.id)??[];
  const assessmentKey=JSON.stringify(qwenIds.flatMap(id=>job.outputs[id+'.assessments']??[]).sort());
  useEffect(()=>{
    let live=true;setResults([]);setError('');
    const ids=new Set<string>(JSON.parse(assessmentKey));
    if(!job.batch_id||!ids.size){setLoading(false);return}
    setLoading(true);
    api('/batches/'+job.batch_id).then(batch=>{
      if(live)setResults(batch.items.flatMap((item:any)=>item.reviews
        .filter((review:any)=>ids.has(review.id)&&qwenTasks.has(review.task))
        .map((review:any)=>({...review,image_id:item.id,name:item.name}))));
    }).catch(e=>{if(live)setError(String(e))}).finally(()=>{if(live)setLoading(false)});
    return()=>{live=false};
  },[job.id,job.batch_id,assessmentKey]);
  return <section className="review-request" aria-label="本任务Qwen点评结果">
    <h3>本任务Qwen点评</h3>
    <small>任务 {job.id} · {new Date(job.created_at).toLocaleString()} · 批次 {job.batch_id??'未关联'}</small>
    <p>仅显示该任务明确使用的Qwen记录，包括其复用的缓存。查看结果不会启动模型或外部复核。</p>
    {loading&&<p role="status">正在读取点评…</p>}
    {error&&<p className="model-warning" role="alert">{error}</p>}
    {!loading&&!error&&!results.length&&<p>{['queued','running','pausing','paused','cancelling'].includes(job.status)
      ?'点评节点尚未提交结果；节点完成后会自动显示。':'此任务没有已保存的Qwen点评结果。'}</p>}
    {results.map(result=><details key={result.image_id+result.id} open={results.length===1}>
      <summary>{result.name} · {result.task==='crop_explanation'?'裁剪取舍解释':'文字点评'}</summary>
      <small>图片 {result.image_id} · 记录 {result.id}</small>
      <small>原计算：{new Date(result.created_at).toLocaleString()}{result.used_at?' · 本批次使用：'+new Date(result.used_at).toLocaleString():''}</small>
      <pre>{result.text}</pre>
      <a href={`/api/assets/${result.image_id}/view?max_edge=1536`} target="_blank" rel="noreferrer">查看对应版本图片</a>
    </details>)}
  </section>
}

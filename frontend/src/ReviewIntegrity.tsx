import {useState} from 'react';
import {api,errorMessage,formatReviewerModel} from './api';
export function ReviewIdentity({review}:{review:any}){
  const kind=({human:'人工',agent:'Agent',unknown:'来源类型未声明'} as Record<string,string>)[review.reviewer_type??'unknown'];
  const independence=({declared_clean:'自报未接触前置评价',prior_exposure:'已接触前置评价，非独立盲评',unknown:'独立性未声明'} as Record<string,string>)[review.independence??'unknown'];
  const modelName=formatReviewerModel(review.source,review.reviewer_name,review.model_label);
  return <div className="review-identity-line">
    <span className="review-model-badge" title={review.reviewer_name||review.source}>✦ {modelName}</span>
    <small>{kind} · {review.reviewer_name||review.source} {review.reviewer_id?'· '+review.reviewer_id:''} · {independence}{review.review_purpose==='spot_check'?' · 人工抽查记录':''}</small>
  </div>
}
export function ReviewEvidence({item}:{item:any}){
  const [first,setFirst]=useState<any>(null),[error,setError]=useState('');
  return <>{item.independent_observation_id&&<details onToggle={e=>{if(e.currentTarget.open&&!first)api('/observations/'+item.independent_observation_id).then(setFirst).catch(e=>setError(errorMessage(e)))}}>
    <summary>封存的独立观察 · {item.independent_observation_id}</summary>{error&&<p role="alert">{error}</p>}
    {first&&<><small>封存：{new Date(first.created_at).toLocaleString()} · 解锁前置意见：{first.context_revealed_at?new Date(first.context_revealed_at).toLocaleString():'未解锁'}</small>
      <pre>{first.content.observation}</pre>{first.content.evidence.map((e:any,index:number)=><p key={index}>{e.region}：{e.observation}</p>)}<p>{first.content.uncertainty}</p></>}
  </details>}
  {item.revision_reason&&<p>修改首轮观察的理由：{item.revision_reason}</p>}
  {!!item.claim_checks?.length&&<details><summary>逐条核对证据（{item.claim_checks.length}）</summary>{item.claim_checks.map((check:any,index:number)=><section key={index}>
    <b>{({supported:'有图像依据',unsupported:'依据不足',contradicted:'与图不符',uncertain:'无法确认',subjective:'审美取舍'} as Record<string,string>)[check.status]}</b>
    <p>前置主张：{check.claim}</p><small>{check.assessment_id}</small><p>区域／元素：{check.region}</p><p>本次证据：{check.evidence}</p>
  </section>)}</details>}</>
}

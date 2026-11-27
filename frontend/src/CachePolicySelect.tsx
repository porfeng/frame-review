export type CachePolicy='reuse'|'refresh';
export function CachePolicySelect({value,onChange}:{value:CachePolicy;onChange:(value:CachePolicy)=>void}){
  return <label className="cache-policy">本次评测结果<select value={value} onChange={e=>onChange(e.target.value as CachePolicy)}>
    <option value="reuse">优先使用缓存（默认）</option><option value="refresh">重新计算，保留旧结果</option>
  </select><small>只作用于本次选择的图片和模型节点，不清空其他缓存，也不关闭模型保温。</small></label>
}

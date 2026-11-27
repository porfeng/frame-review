import type {Node} from './api';

function record(value:unknown):value is Record<string,unknown>{
  return typeof value==='object'&&value!==null&&!Array.isArray(value);
}

function stringList(value:unknown):value is string[]{
  return Array.isArray(value)&&value.every(item=>typeof item==='string');
}

export function parseNodeDraft(draft:string):Node[]{
  let parsed:unknown;
  try{parsed=JSON.parse(draft)}catch{throw new Error('JSON 格式无效，请检查括号、引号与逗号。')}
  if(!Array.isArray(parsed)||parsed.length<1||parsed.length>40)throw new Error('计划需要包含 1 至 40 个节点。');
  const ids=new Set<string>();
  const fields=new Set(['id','type','inputs','params','model_ids','after','cache_policy']);
  return parsed.map((node,index)=>{
    const label=`第 ${index+1} 个节点`;
    if(!record(node))throw new Error(`${label}需要是 JSON 对象。`);
    const {id,type,inputs={},params={},model_ids,after,cache_policy}=node;
    if(typeof id!=='string'||!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id)||ids.has(id)){
      throw new Error(`${label}的 ID 无效或重复。请用字母开头，最多 64 个英文字母、数字、下划线或连字符。`);
    }
    if(typeof type!=='string'||!type.trim())throw new Error(`${label}缺少节点类型。`);
    if(!record(inputs)||!Object.values(inputs).every(value=>typeof value==='string')){
      throw new Error(`${label}的 inputs 必须是字符串映射。`);
    }
    if(!record(params))throw new Error(`${label}的 params 必须是 JSON 对象。`);
    for(const field of ['size','location','destination']){
      if(params[field]!=null&&typeof params[field]!=='string'){
        throw new Error(`${label}的 ${field} 必须是字符串。`);
      }
    }
    if((after!==undefined&&!stringList(after))||(model_ids!==undefined&&!stringList(model_ids))){
      throw new Error(`${label}的 after 和 model_ids 必须是字符串数组。`);
    }
    if(cache_policy!==undefined&&cache_policy!=='reuse'&&cache_policy!=='refresh'){
      throw new Error(`${label}的缓存策略只能为 reuse 或 refresh。`);
    }
    if(Object.keys(node).some(field=>!fields.has(field)))throw new Error(`${label}包含未知字段。`);
    ids.add(id);
    return {id,type,inputs:inputs as Record<string,string>,params,after,model_ids,cache_policy};
  });
}

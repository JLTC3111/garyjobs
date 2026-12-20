import {StorageOperationError} from '../_shared/storage/index.mjs';

export async function scanVacancyInventory({bucket,storage,rpc,signal}) {
  if (!bucket) return {configured:false,observed:0};
  let cursor,observed=0;
  try {
    const initial=await rpc('inventory_cursor',{p_bucket:bucket});
    if (!initial.ok) throw new Error('inventory_unavailable');
    cursor=await initial.json();
    for(let page=0;cursor&&page<4&&!signal?.aborted;page++){
      const result=await storage.list(bucket,{cursor:cursor.cursor??undefined,limit:100});
      const recorded=await rpc('inventory_page',{p_bucket:bucket,p_cycle:cursor.cycle,p_cursor:cursor.cursor,p_next:result.cursor,p_items:result.items});
      if(!recorded.ok)throw new Error('inventory_unavailable');
      if(await recorded.json()!==true)break;
      observed+=result.items.length;
      cursor=result.cursor?{cycle:cursor.cycle,cursor:result.cursor}:null;
    }
    return {configured:true,observed,continuing:!!cursor};
  }catch(issue){
    const reason=issue instanceof StorageOperationError?issue.code:'inventory_unavailable';
    if(cursor)await rpc('inventory_failure',{p_bucket:bucket,p_cycle:cursor.cycle,p_cursor:cursor.cursor,
      p_reason:reason,p_reset:!!cursor.cursor&&issue instanceof StorageOperationError&&issue.status===400}).catch(()=>null);
    return {configured:true,observed,failed:reason};
  }
}

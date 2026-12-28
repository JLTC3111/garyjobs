import {storageRef} from '../_shared/storage/index.mjs';
import {boundedMediaBytes,mediaHash,uploadVerifiedMedia,settleMediaQueue} from '../_shared/media-quarantine.mjs';
import {scanVacancyInventory} from '../jobs-vacancy-image/inventory.mjs';
import {normalizeProfileWebp} from '../_shared/jobs-profile-webp.mjs';

export const jobsR2Buckets=['garyjobs-r2-vacancy-images','garyjobs-r2-candidate-cvs','garyjobs-r2-profile-photos','garyjobs-r2-deletion'];
const cors={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'POST,PUT,OPTIONS',
  'Access-Control-Allow-Headers':'authorization,apikey,content-type,x-client-info,x-jobs-media-action,x-jobs-avatar-owner,x-jobs-avatar-version,x-jobs-cleanup-key',
  'Cache-Control':'no-store','Referrer-Policy':'no-referrer'};
const json=(body,status=200)=>Response.json(body,{status,headers:cors});
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const readText=(request,header)=>decodeURIComponent(request.headers.get(header)||'');

export function jobsMediaHandler({namespace,storage,authenticate,role,rpc,cleanupKey}){
  const prefix='jobs/'+namespace+'/';
  const avatarReference=row=>{
    if(!row.storage_key?.startsWith(prefix+'avatars/'))throw new Error('invalid_reference');
    return storageRef('r2','garyjobs-r2-profile-photos',row.storage_key);
  };
  const uploadAction=(actor,action,data)=>rpc('jobs_media_upload_action',{p_actor:actor,p_action:action,p_data:data});
  const complete=(id,action)=>rpc('jobs_media_cleanup_finish',{p_id:id,p_action:action});
  async function cleanLegacyAvatars(owner){
    // Reuse the legacy worker's ownership-checked claims and deletion fence.
    const claims=await rpc('jobs_avatar_maintenance',{p_action:'claim',p_owner:owner});
    if(!Array.isArray(claims)||claims.length>8)throw new Error('invalid_avatar_claim');
    let processed=0;
    for(const claim of claims){
      const [userId,file]=String(claim.path).split('/');
      if(!uuid.test(claim.id)||!uuid.test(claim.cleanup_token)||!uuid.test(userId)||file!==claim.id+'.webp'
        ||claim.path!==`${userId}/${file}`||owner&&userId!==owner||typeof claim.remove_object!=='boolean')continue;
      try{
        if(claim.remove_object)await storage.remove(storageRef('supabase','gary-jobs-profile-photos',claim.path)).catch(()=>{});
        // The RPC confirms Storage metadata is absent before deleting the claim.
        if(await rpc('jobs_avatar_maintenance',{p_action:'finish',p_id:claim.id,p_token:claim.cleanup_token}))processed++;
      }catch{/* A failed claim becomes retryable after its existing lease. */}
    }
    return {processed,pending:claims.length-processed};
  }
  async function clean(owner=null){
    const claims=await rpc('jobs_media_cleanup_claim',{p_namespace:namespace,p_owner:owner});
    let processed=0;
    for(const queue of claims){
      try{
        // Legacy vacancy keys are UUIDs. All other sources belong to our project prefix.
        if(queue.source_kind!=='vacancy'&&!queue.source_key.startsWith(prefix))throw new Error('invalid_reference');
        if(!queue.deletion_key.startsWith(prefix+'deletion/'))throw new Error('invalid_reference');
        if(await settleMediaQueue({storage,queue,finish:complete}))processed++;
        else await complete(queue.id,'retry');
      }catch{await complete(queue.id,'retry').catch(()=>{});}
    }
    const legacy=await cleanLegacyAvatars(owner);
    return {processed:processed+legacy.processed,pending:claims.length-processed+legacy.pending};
  }
  return async request=>{
    if(request.method==='OPTIONS')return new Response(null,{status:204,headers:cors});
    const url=new URL(request.url);
    try{
      if(request.method==='POST'&&url.searchParams.has('cleanup')){
        if(!cleanupKey||request.headers.get('x-jobs-cleanup-key')!==cleanupKey)return json({error:'forbidden'},403);
        return json(await clean());
      }
      const actor=await authenticate(request.headers.get('authorization')).catch(()=>null);
      if(!actor)return json({error:'forbidden'},401);
      if(request.method==='PUT'){
        if(request.headers.get('x-jobs-media-action')!=='avatar')return json({error:'invalid_media'},400);
        if(request.headers.get('content-type')?.split(';')[0]!=='image/webp')return json({error:'invalid_media'},415);
        const bytes=normalizeProfileWebp(await boundedMediaBytes(request.body,102400));
        if(!bytes)return json({error:'invalid_media'},415);
        const args={owner:readText(request,'x-jobs-avatar-owner'),expected:readText(request,'x-jobs-avatar-version'),namespace};
        const row=await uploadAction(actor,'avatar_reserve',{...args,size_bytes:bytes.length,fingerprint:await mediaHash(bytes)});
        await uploadVerifiedMedia(storage,avatarReference(row),bytes,'image/webp');
        const saved=await uploadAction(actor,'avatar_ready',{...args,id:row.id});
        await clean(actor).catch(()=>{});
        return json(saved);
      }
      if(request.method!=='POST')return json({error:'invalid_media'},405);
      const data=JSON.parse(new TextDecoder().decode(await boundedMediaBytes(request.body,4096)));
      if(data.action==='avatar_read'){
        const row=await uploadAction(actor,'avatar_read',{path:data.path});
        const ref=avatarReference(row),info=await storage.stat(ref);
        if(info.contentType!=='image/webp'||info.sizeBytes!==row.size_bytes)return json({error:'not_found'},404);
        return new Response(await storage.download(ref),{headers:{...cors,'Content-Type':'application/octet-stream','Content-Length':String(row.size_bytes),'X-Content-Type-Options':'nosniff'}});
      }
      if(data.action==='avatar_remove'){
        const saved=await uploadAction(actor,'avatar_remove',{expected:data.expected,owner:data.owner});
        await clean(actor).catch(()=>{});
        return json(saved);
      }
      // The report covers every stored file, so everything below is for protected Jobs Owners.
      const permissions=await role(actor);
      if(permissions?.role!=='admin'||!permissions.protected)return json({error:'forbidden'},403);
      if(data.action==='catalogue')return json(await rpc('jobs_media_catalogue',{p_actor:actor,p_namespace:namespace,p_bucket:data.bucket||'',p_view:data.view||'inventory',p_query:data.query||'',p_offset:data.offset||0}));
      if(data.action==='scan'){
        if(!jobsR2Buckets.includes(data.bucket))return json({error:'invalid_bucket'},400);
        return json(await scanVacancyInventory({bucket:data.bucket,storage,signal:request.signal,
          rpc:async(name,args)=>{try{return Response.json(await rpc('jobs_vacancy_image_'+name,args));}catch{return new Response(null,{status:503});}}}));
      }
      if(['expire_now','quarantine_unregistered'].includes(data.action)){
        if(data.confirm!==true)return json({error:'forbidden'},403);
        const queue=await rpc('jobs_media_admin_action',{p_actor:actor,p_namespace:namespace,p_action:data.action,p_id:data.id,p_bucket:data.bucket});
        try{
          if(!await settleMediaQueue({storage,queue,finish:complete}))throw new Error('deletion_pending');
          return json({processed:1,pending:0});
        }catch{await complete(queue.id,'retry').catch(()=>{});return json({processed:0,pending:1});}
      }
      if(data.action==='cleanup'){
        if(data.confirm!==true)return json({error:'forbidden'},403);
        return json(await clean());
      }
      return json({error:'invalid_media'},400);
    }catch(error){
      const status=error?.code==='42501'?403:error?.code==='PT409'?409:error?.code==='23514'||error?.code==='22P02'||error instanceof SyntaxError?400:503;
      return json({error:status===403?'forbidden':status===409?'conflict':status===400?'invalid_media':'media_unavailable'},status);
    }
  };
}

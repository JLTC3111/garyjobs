import {storageRef} from '../_shared/storage/index.mjs';

const maxBytes = 10 * 1024 * 1024;
const types = {
  'application/pdf': bytes => starts(bytes, [37,80,68,70,45]),
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': bytes => starts(bytes, [80,75,3,4]),
  'image/jpeg': bytes => starts(bytes, [255,216,255]),
  'image/png': bytes => starts(bytes, [137,80,78,71,13,10,26,10]),
  'image/webp': bytes => starts(bytes,[82,73,70,70]) && starts(bytes.subarray(8),[87,69,66,80])
};
const starts = (bytes, signature) => signature.every((value,index) => bytes[index] === value);
const cors = {
  'Access-Control-Allow-Origin':'*',
  'Access-Control-Allow-Headers':'authorization,apikey,x-client-info,content-type,x-jobs-media-kind,x-jobs-candidate-id,x-jobs-application-id,x-jobs-file-name',
  'Access-Control-Allow-Methods':'POST,PUT,OPTIONS',
  'Cache-Control':'no-store',
  'Referrer-Policy':'no-referrer'
};
const response = (data,status=200) => Response.json(data,{status,headers:cors});
const summary = row => ({
  id:row.id, kind:row.kind, file_name:row.file_name, mime_type:row.mime_type,
  size_bytes:row.size_bytes, state:row.state, created_at:row.created_at, ready_at:row.ready_at,
  application_id:row.application_id, can_delete:row.can_delete===true, busy:row.state==='pending' && Date.parse(row.lease_until)>Date.now()
});

async function boundedBytes(request, limit=maxBytes) {
  if (!request.body || Number(request.headers.get('content-length'))>limit) throw new Error('jobs.media_invalid');
  const reader=request.body.getReader();
  const chunks=[];
  let size=0;
  try {
    for (;;) {
      const {value,done}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>limit)throw new Error('jobs.media_invalid');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(()=>{}); }
  if(!size)throw new Error('jobs.media_invalid');
  const bytes=new Uint8Array(size);
  let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  return bytes;
}
const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');

export function candidateMediaHandler({authenticate, action, storage, namespace}) {
  const prefix='jobs/'+namespace+'/candidates/';
  const ref = row => {
    if(!row.object_path.startsWith(prefix+row.candidate_id+'/'))throw new Error('jobs.media_invalid');
    return storageRef('r2',row.bucket,row.object_path);
  };
  return async request => {
    if(request.method==='OPTIONS')return new Response(null,{status:204,headers:cors});
    if(!['POST','PUT'].includes(request.method))return response({error:'jobs.media_invalid'},405);
    const actor=await authenticate(request.headers.get('authorization')).catch(()=>null);
    if(!actor)return response({error:'jobs.forbidden'},401);
    const call=(operation,data)=>action(actor,operation,data);
    try {
      if(request.method==='PUT'){
        const kind=request.headers.get('x-jobs-media-kind');
        const mime=request.headers.get('content-type')?.split(';')[0];
        const name=Array.from(decodeURIComponent(request.headers.get('x-jobs-file-name')||'').replace(/[\p{Cc}\\/]/gu,'_')).slice(0,200).join('');
        if(!name || !Object.hasOwn(types,mime) || !['cv','document','portrait'].includes(kind)
          || kind==='portrait'&&!mime.startsWith('image/') || kind==='cv'&&mime.startsWith('image/'))
          return response({error:'jobs.media_invalid'},400);
        const bytes=await boundedBytes(request);
        if(!types[mime](bytes))return response({error:'jobs.media_invalid'},400);
        const fingerprint=await hash(bytes);
        const row=await call('reserve',{
          candidate_id:request.headers.get('x-jobs-candidate-id'),
          application_id:request.headers.get('x-jobs-application-id'),
          kind,mime_type:mime,file_name:name,size_bytes:bytes.byteLength,fingerprint,namespace
        });
        if(row.state==='ready')return response(summary(row));
        const reference=ref(row);
        // An ambiguous PUT can be reconciled from the immutable reservation.
        let existing;
        try { existing=await storage.stat(reference); } catch(error) { if(error.code!=='not_found')throw error; }
        if(!existing || existing.sizeBytes!==bytes.byteLength || existing.contentType!==mime){
          try { await storage.upload(reference,bytes,{contentType:mime,cacheSeconds:0}); }
          catch(error) {
            // The object may have been stored even if the response was lost.
            try { existing=await storage.stat(reference); } catch { throw error; }
            if(existing.sizeBytes!==bytes.byteLength || existing.contentType!==mime)throw error;
          }
        }
        const verified=await storage.stat(reference);
        if(verified.sizeBytes!==bytes.byteLength || verified.contentType!==mime)throw new Error('jobs.media_unavailable');
        // Verify actual stored bytes before attaching to a candidate/application.
        const stored=await boundedBytes(new Response(await storage.download(reference)));
        if(await hash(stored)!==fingerprint)throw new Error('jobs.media_unavailable');
        return response(summary(await call('ready',{id:row.id,lease_id:row.lease_id})));
      }
      const data=JSON.parse(new TextDecoder().decode(await boundedBytes(request,4096)));
      if(data.action==='list'){
        const result=await call('list',{candidate_id:data.candidate_id});
        const items=result.items.map(summary);
        const portrait=result.items.filter(row=>row.kind==='portrait'&&row.state==='ready').sort((a,b)=>Date.parse(b.ready_at)-Date.parse(a.ready_at))[0];
        let portrait_url='';
        if(portrait)portrait_url=await storage.signDownload(ref(portrait),{expiresInSeconds:300});
        return response({enabled:result.enabled,items,portrait_url});
      }
      if(data.action==='portraits'){
        const rows=await call('portraits',{candidate_ids:data.candidate_ids});
        const portraits=await Promise.all(rows.map(async row=>({candidate_id:row.candidate_id,url:await storage.signDownload(ref(row),{expiresInSeconds:300})})));
        return response(portraits);
      }
      if(data.action==='read'){
        const row=await call('read',{id:data.id});
        return response({url:await storage.signDownload(ref(row),{expiresInSeconds:60,downloadName:row.file_name})});
      }
      if(data.action==='delete'){
        const row=await call('delete_begin',{id:data.id});
        const reference=ref(row);
        await storage.remove(reference);
        // Do not remove the registry until the object is confirmed gone.
        try { await storage.stat(reference); throw new Error('jobs.media_unavailable'); }
        catch(error) { if(error.code!=='not_found')throw error; }
        await call('delete_finish',{id:row.id});
        return response({deleted:true});
      }
      return response({error:'jobs.media_invalid'},400);
    } catch(error) {
      const forbidden=error?.code==='42501';
      const invalid=error?.code==='23514'||error?.code==='22P02'||error?.message==='jobs.media_invalid'||error instanceof SyntaxError||error instanceof URIError;
      const busy=error?.message==='jobs.media_busy';
      return response({error:forbidden?'jobs.forbidden':invalid?'jobs.media_invalid':busy?'jobs.media_busy':'jobs.media_unavailable'},forbidden?403:invalid?400:busy?409:503);
    }
  };
}

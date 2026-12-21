import {storageRef} from './storage/index.mjs';

export async function statOrMissing(storage,ref){
  try{return await storage.stat(ref);}catch(error){if(error.code==='not_found')return null;throw error;}
}
export async function boundedMediaBytes(stream,limit=10*1024*1024,allowEmpty=false){
  if(!stream)throw new Error('invalid_media');
  const reader=stream.getReader(),chunks=[];
  let total=0;
  try{
    for(;;){
      const {value,done}=await reader.read();if(done)break;
      total+=value.length;if(total>limit)throw new Error('invalid_media');
      chunks.push(value);
    }
  }finally{await reader.cancel().catch(()=>{});}
  if(!total&&!allowEmpty)throw new Error('invalid_media');
  const bytes=new Uint8Array(total);let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  return bytes;
}
export const mediaHash=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
export async function verifyMedia(storage,ref,bytes,type){
  const info=await storage.stat(ref);
  if(info.sizeBytes!==bytes.length||info.contentType!==type)throw new Error('verification_failed');
  const stored=await boundedMediaBytes(await storage.download(ref),10*1024*1024,bytes.length===0);
  if(await mediaHash(stored)!==await mediaHash(bytes))throw new Error('verification_failed');
}
export async function uploadVerifiedMedia(storage,ref,bytes,type){
  try{await storage.upload(ref,bytes,{contentType:type,cacheSeconds:0});}
  catch(error){if(!['conflict','provider_error','invalid_response'].includes(error.code))throw error;}
  await verifyMedia(storage,ref,bytes,type);
}

// Every copy uses a durable queue locator. Confirm bytes at the destination
// before removing the source, and keep the queue until provider absence.
export async function settleMediaQueue({storage,queue,finish}){
  const destination=storageRef('r2','garyjobs-r2-deletion',queue.deletion_key);
  if(queue.phase==='expired')return true;
  if(queue.phase==='done'){
    if(queue.mode!=='quarantine'||Date.parse(queue.expires_at)>Date.now())return true;
    if(await statOrMissing(storage,destination))await storage.remove(destination).catch(()=>{});
    if(await statOrMissing(storage,destination))throw new Error('deletion_unconfirmed');
    return finish(queue.id,'expired');
  }
  const source=storageRef('r2',queue.source_bucket,queue.source_key);
  const present=await statOrMissing(storage,source);
  if(present&&(queue.size_bytes!=null&&present.sizeBytes!==Number(queue.size_bytes)||queue.source_etag&&present.etag!==queue.source_etag))throw new Error('source_mismatch');
  if(queue.mode==='quarantine'){
    const copied=await statOrMissing(storage,destination);
    if(present){
      const bytes=await boundedMediaBytes(await storage.download(source),10*1024*1024,present.sizeBytes===0);
      if(bytes.length!==present.sizeBytes)throw new Error('source_mismatch');
      if(copied)await verifyMedia(storage,destination,bytes,present.contentType);
      else await uploadVerifiedMedia(storage,destination,bytes,present.contentType);
      if(!await finish(queue.id,'copied'))throw new Error('claim_lost');
    }else if(queue.phase!=='copied'){
      // The source either never arrived or was removed after copying. A
      // preexisting unverified destination is retained for operator review.
      if(copied)throw new Error('copy_unconfirmed');
      if(!await finish(queue.id,'absent'))throw new Error('claim_lost');
    }else if(!copied||queue.size_bytes!=null&&copied.sizeBytes!==Number(queue.size_bytes))throw new Error('copy_unconfirmed');
  }
  if(present)await storage.remove(source).catch(()=>{});
  if(await statOrMissing(storage,source))throw new Error('deletion_unconfirmed');
  return finish(queue.id,'finish');
}

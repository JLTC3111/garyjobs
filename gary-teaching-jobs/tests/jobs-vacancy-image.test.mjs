import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {crc32} from 'node:zlib';
import {inspectImage, maxImageBytes, storedVacancyImage} from '../supabase/functions/jobs-vacancy-image/image.mjs';
import {vacancyImageHandler} from '../supabase/functions/jobs-vacancy-image/handler.mjs';
import {StorageOperationError} from '../supabase/functions/_shared/storage/index.mjs';
import {previewVacancyImage,uploadVacancyImage} from '../dist/jobs-vacancy-image.js';
import {editorialPhoto,imageDetails,optimizeImage} from '../dist/image-optimization.js';
import {imageBytes} from './helpers/jobs-avatar-webp.mjs';

test('metadata-heavy PNG is re-encoded rather than rejected at the photo size limit',async()=>{
 const png=await readFile(new URL('../dist/assets/favicon-32.png',import.meta.url));
 const metadata=Buffer.concat([Buffer.from('Description\0'),Buffer.alloc(700000,65)]);
 const chunk=Buffer.alloc(metadata.length+12);
 chunk.writeUInt32BE(metadata.length,0);chunk.write('tEXt',4);metadata.copy(chunk,8);
 chunk.writeUInt32BE(crc32(chunk.subarray(4,chunk.length-4)),chunk.length-4);
 const original=Buffer.concat([png.subarray(0,png.length-12),chunk,png.subarray(png.length-12)]);
 assert.equal(imageDetails(original).protectedMetadata,true);
 assert.ok(original.length>editorialPhoto.maxBytes);
 let encodes=0;
 const win={Blob,createImageBitmap:async()=>({width:32,height:32,close(){}}),document:{createElement(){
   const canvas={width:0,height:0,getContext(){return {clearRect(){},drawImage(){},getImageData(){return {data:new Uint8ClampedArray(canvas.width*canvas.height*4)};}};},
     toBlob(callback,type){encodes++;assert.equal(type,'image/webp');callback(new Blob([imageBytes],{type}));}};
   return canvas;
 }}};
 const result=await optimizeImage(new File([original],'protected.png',{type:'image/png'}),editorialPhoto,{win,stillOnly:true});
 assert.ok(encodes>0);
 assert.equal(result.contentType,'image/webp');
 assert.equal(imageDetails(new Uint8Array(await result.body.arrayBuffer())).protectedMetadata,false);
 assert.ok(result.body.size<editorialPhoto.maxBytes);
});

test('browser upload uses verified image bytes and stops if the account changes during optimization',async t=>{
 const png=await readFile(new URL('../dist/assets/favicon-32.png',import.meta.url));
 const mislabeled=new File([png],'photo.jpg',{type:'image/jpeg'});
 const priorBitmap=globalThis.createImageBitmap, priorXhr=globalThis.XMLHttpRequest;
 t.after(()=>{
  if(priorBitmap)globalThis.createImageBitmap=priorBitmap;else delete globalThis.createImageBitmap;
  if(priorXhr)globalThis.XMLHttpRequest=priorXhr;else delete globalThis.XMLHttpRequest;
 });
 globalThis.createImageBitmap=async()=>({width:32,height:32,close(){}});
 const requests=[];
 globalThis.XMLHttpRequest=class {
  headers={};upload={};
  open(method,url){this.method=method;this.url=url;}
  setRequestHeader(key,value){this.headers[key]=value;}
  send(bytes){requests.push({bytes,headers:this.headers,method:this.method});this.status=201;this.response={id:'created'};this.onload();}
 };
 const session=id=>({data:{session:{access_token:'fixture-'+id,user:{id}}}});
 const db={auth:{getSession:async()=>session('editor')}};
 const vacancy='11000000-0000-4000-8000-000000000001';
 assert.deepEqual(await uploadVacancyImage(db,vacancy,mislabeled,()=>{}),{id:'created'});
 assert.equal(requests[0].headers['Content-Type'],'image/png');
 assert.equal(requests[0].headers.Authorization,'Bearer fixture-editor');
 assert.deepEqual(Buffer.from(await requests[0].bytes.arrayBuffer()),png);
 let reads=0;
 db.auth.getSession=async()=>session(++reads===1?'editor':'another-user');
 await assert.rejects(uploadVacancyImage(db,vacancy,mislabeled,()=>{}),/jobs.vacancy_image_forbidden/);
 assert.equal(requests.length,1);
});

test('browser preview requests an authenticated provider-aware grant and rejects a changed account or invalid origin',async t=>{
 const id='11000000-0000-4000-8000-000000000001';
 const signed=`https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/jobs-vacancy-images-r2/${id}?X-Amz-Signature=fixture`;
 const original=globalThis.fetch;
 t.after(()=>{globalThis.fetch=original;});
 const session=user=>({data:{session:{access_token:'fixture-'+user,user:{id:user}}}});
 const db={auth:{getSession:async()=>session('editor')}};
 let result=signed;
 globalThis.fetch=async(url,options)=>{
  assert.match(url,new RegExp(`\\?preview=${id}$`));
  assert.equal(options.method,'POST');
  assert.equal(options.headers.authorization,'Bearer fixture-editor');
  return Response.json({url:result});
 };
 assert.equal(await previewVacancyImage(db,id),signed);
 result=`https://other.example/${id}?X-Amz-Signature=fixture`;
 await assert.rejects(()=>previewVacancyImage(db,id),/preview_failed/);
 result=signed;
 let reads=0;
 db.auth.getSession=async()=>session(++reads===1?'editor':'different-user');
 await assert.rejects(()=>previewVacancyImage(db,id),/forbidden/);
});

test('server distinguishes supported image bytes, rejects truncation, mismatch and oversized dimensions',async()=>{
 const png=await readFile(new URL('../dist/assets/favicon-32.png',import.meta.url));
 const webp=await readFile(new URL('../dist/assets/hanoi.webp',import.meta.url));
 assert.deepEqual(inspectImage(png,'image/png'),{width:32,height:32});
 assert.ok(inspectImage(webp,'image/webp'));
 assert.equal(inspectImage(png,'image/webp'),undefined);
 for(const [bytes,type] of [[png,'image/png'],[webp,'image/webp']]){
  assert.equal(inspectImage(bytes.subarray(0,-1),type),undefined);
 }
 const oversized=Buffer.from(png);
 oversized.writeUInt32BE(4097,16);
 assert.equal(inspectImage(oversized,'image/png'),undefined);
});

test('unverified or invalid uploads cannot reach managed Storage',async()=>{
 const api='https://supabase.example.test', id='11000000-0000-4000-8000-000000000001';
 const requests=[];
 const handler=vacancyImageHandler({
  url:api,publishableKey:'publishable',serviceKey:'server',cleanupKey:'disabled-test',
  fetcher:async(url,options)=>{
   requests.push({url,options});
   if(url.endsWith('/jobs_capabilities'))return Response.json({edit:options.headers.authorization==='Bearer fixture-editor'});
   return Response.json({}, {status:403});
  },
 });
 const send=(body,headers={})=>handler(new Request(api+'/?vacancy='+id,{method:'POST',body,headers}));
 const png=await readFile(new URL('../dist/assets/favicon-32.png',import.meta.url));
 const headers={authorization:'Bearer fixture-editor','content-type':'image/png'};
 assert.equal((await send(png,{'content-type':'image/png'})).status,401);
 assert.equal((await send('<svg/>',{...headers,'content-type':'image/svg+xml'})).status,415);
 const denied=new Request(api+'/?vacancy='+id,{method:'POST',body:png,headers:{...headers,authorization:'Bearer fixture-recruiter'}});
 assert.equal((await handler(denied)).status,403);
 assert.equal(denied.bodyUsed,false,'an unauthorized request is rejected before reading the image');
 assert.equal((await send('<svg/>',headers)).status,422);
 assert.equal((await send(new Uint8Array(maxImageBytes+1),headers)).status,413);
 assert.ok(requests.every(call=>call.url.endsWith('/jobs_capabilities')));
 assert.equal((await send(png,headers)).status,403);
 assert.equal(requests.length,5);
 const reservation=requests.at(-1);
 assert.match(reservation.url,/\/rpc\/jobs_vacancy_image_reserve_managed$/);
 assert.equal(reservation.options.headers.authorization,headers.authorization);
 const reserved=JSON.parse(reservation.options.body);
 assert.equal(reserved.p_mime,'image/webp');
 assert.equal(reserved.p_width,32);
 assert.equal(reserved.p_height,32);
});

test('png uploads become same-size webp, webp stays unchanged, and an oversized result is not reserved',async()=>{
 const png=await readFile(new URL('../dist/assets/favicon-32.png',import.meta.url));
 const webp=await readFile(new URL('../dist/assets/hanoi.webp',import.meta.url));
 const converted=await storedVacancyImage(png,'image/png');
 assert.equal(converted.type,'image/webp');
 assert.deepEqual(inspectImage(converted.bytes,'image/webp'),{width:32,height:32});
 const kept=await storedVacancyImage(webp,'image/webp');
 assert.equal(kept.type,'image/webp');
 assert.deepEqual(Buffer.from(kept.bytes),webp);
 assert.deepEqual(await storedVacancyImage(png,'image/png',async()=>new Uint8Array(maxImageBytes+1)),{error:'file_size'});
 const requests=[];
 const handler=vacancyImageHandler({
  url:'https://supabase.example.test',publishableKey:'publishable',serviceKey:'server',cleanupKey:'disabled-test',
  prepareImage:async()=>({error:'file_size'}),
  fetcher:async url=>{requests.push(url);return Response.json({edit:true});},
 });
 const response=await handler(new Request('https://supabase.example.test/?vacancy=11000000-0000-4000-8000-000000000001',{
  method:'POST',body:png,headers:{authorization:'Bearer staff','content-type':'image/png'},
 }));
 assert.equal(response.status,413);
 assert.deepEqual(requests,['https://supabase.example.test/rest/v1/rpc/jobs_capabilities']);
});

test('uncertain R2 upload is finalized only after reconciling the exact reserved bytes',async()=>{
 const api='https://supabase.example.test',id='11000000-0000-4000-8000-000000000001';
 const ref={provider:'r2',bucket:'jobs-vacancy-images-r2',key:id};
 const bytes=new Uint8Array([1,2,3]);
 let actual=bytes;
 const finalized=[];
 const handler=vacancyImageHandler({
  url:api,publishableKey:'publishable',serviceKey:'server',cleanupKey:'disabled-test',
  prepareImage:async()=>({type:'image/webp',bytes,width:32,height:32}),
  storage:{
   async upload(target,body){assert.deepEqual(target,ref);assert.deepEqual(body,bytes);throw new StorageOperationError('provider_error');},
   async stat(target){assert.deepEqual(target,ref);return {ref,sizeBytes:3,contentType:'image/webp',id:null,version:null,etag:'opaque'};},
   async download(target){assert.deepEqual(target,ref);return new Response(actual).body;},
  },
  async fetcher(url,options){
   if(url.endsWith('/jobs_capabilities'))return Response.json({edit:true});
   if(url.endsWith('/jobs_vacancy_image_reserve_managed'))return Response.json({id,...ref,mime_type:'image/webp',size_bytes:3,object_id:null,version:null,etag:null});
   if(url.endsWith('/jobs_vacancy_image_ready_managed')){finalized.push(JSON.parse(options.body));return Response.json(true);}
   throw Error('Unexpected RPC');
  },
 });
 const send=()=>handler(new Request(api+'/?vacancy='+id,{method:'POST',body:bytes,headers:{authorization:'Bearer editor','content-type':'image/webp'}}));
 assert.equal((await send()).status,201);
 assert.deepEqual(finalized,[{p_image_id:id,p_provider:'r2',p_bucket:ref.bucket,p_key:id,p_mime:'image/webp',p_bytes:3,p_object_id:null,p_version:null,p_etag:'opaque'}]);
 actual=new Uint8Array([1,2,4]);
 assert.equal((await send()).status,502);
 assert.equal(finalized.length,1);
});

test('unauthorized or in-use forget does not delete storage',async()=>{
 const api='https://supabase.example.test', id='11000000-0000-4000-8000-000000000001';
 const requests=[];
 const handler=vacancyImageHandler({
  url:api,publishableKey:'publishable',serviceKey:'server',cleanupKey:'disabled-test',
  fetcher:async(url,options)=>{
   requests.push({url,options});
   if(url.endsWith('/jobs_vacancy_image_forget_managed')&&options.headers.authorization==='Bearer site-owner')
    return Response.json({message:'jobs.vacancy_image_in_use',code:'23514'},{status:400});
   return Response.json({}, {status:403});
  },
 });
 const missing=await handler(new Request(api+'/?forget='+id,{method:'POST'}));
 assert.equal(missing.status,401);
 assert.equal(requests.length,0);
 const forbidden=await handler(new Request(api+'/?forget='+id,{method:'POST',headers:{authorization:'Bearer staff'}}));
 assert.equal(forbidden.status,403);
 const inUse=await handler(new Request(api+'/?forget='+id,{method:'POST',headers:{authorization:'Bearer site-owner'}}));
 assert.equal(inUse.status,409);
 assert.equal((await inUse.json()).code,'in_use');
 assert.equal(requests.length,2);
 assert.match(requests[0].url,/\/jobs_vacancy_image_forget_managed$/);
 assert.equal(requests[0].options.headers.authorization,'Bearer staff');
 assert.equal(requests[1].options.headers.authorization,'Bearer site-owner');
 assert.equal(requests.some(request=>request.options.method==='DELETE'),false);
});

test('forget settles the exact provider only after confirming absence, and preserves retryable claims',async()=>{
 const api='https://supabase.example.test', id='11000000-0000-4000-8000-000000000001';
 const token='12000000-0000-4000-8000-000000000001';
 const ref={provider:'r2',bucket:'jobs-vacancy-images-r2',key:id};
 const locator={id,...ref,mime_type:'image/webp',size_bytes:3,object_id:null,version:null,etag:'opaque',claim_token:token};
 const handlerFor=fixture=>{
  const requests=[], operations=[];
  let present=true;
  const handler=vacancyImageHandler({
   url:api,publishableKey:'publishable',serviceKey:'server',cleanupKey:'disabled-test',
   storage:{
    async stat(actual){
     assert.deepEqual(actual,ref);operations.push('stat');
     if(!present)throw new StorageOperationError('not_found');
     return {ref,sizeBytes:3,contentType:'image/webp',id:null,version:null,etag:fixture.etag||'opaque'};
    },
    async remove(actual){assert.deepEqual(actual,ref);operations.push('remove');present=fixture.presentAfter;},
   },
   fetcher:async(url,options)=>{
    requests.push({url,options});
    if(url.endsWith('/jobs_vacancy_image_forget_managed')) return Response.json(locator);
    if(url.endsWith('/jobs_vacancy_image_cleanup_allowed')) return Response.json(true);
    if(url.endsWith('/jobs_vacancy_image_cleanup_finish_managed')) return Response.json(fixture.finished);
    if(url.endsWith('/jobs_vacancy_image_cleanup_retry_managed')) return Response.json(null);
    return Response.json({}, {status:403});
   },
  });
  return {handler,requests,operations};
 };
 const send=handler=>handler(new Request(api+'/?forget='+id,{method:'POST',headers:{authorization:'Bearer staff'}}));
 const present=handlerFor({presentAfter:true,finished:false});
 assert.equal((await send(present.handler)).status,502);
 assert.deepEqual(present.operations,['stat','remove','stat']);
 assert.equal(present.requests.some(request=>request.url.endsWith('/jobs_vacancy_image_cleanup_retry_managed')),true);
 assert.equal(present.requests.some(request=>request.url.endsWith('/jobs_vacancy_image_cleanup_finish_managed')),false);
 const replaced=handlerFor({etag:'different',presentAfter:true,finished:false});
 assert.equal((await send(replaced.handler)).status,502);
 assert.deepEqual(replaced.operations,['stat']);
 const unfinished=handlerFor({presentAfter:false,finished:false});
 assert.equal((await send(unfinished.handler)).status,502);
 assert.equal(unfinished.requests.at(-1).url.endsWith('/jobs_vacancy_image_cleanup_retry_managed'),true);
 const gone=handlerFor({presentAfter:false,finished:true});
 const deleted=await send(gone.handler);
 assert.equal(deleted.status,200);
 assert.deepEqual(await deleted.json(),{id});
 assert.equal(gone.requests.some(request=>request.url.endsWith('/jobs_vacancy_image_cleanup_retry_managed')),false);
 assert.deepEqual(JSON.parse(gone.requests.at(-1).options.body),{p_image_id:id,p_claim_token:token,p_provider:ref.provider,p_bucket:ref.bucket,p_key:id});
 assert.deepEqual(gone.operations,['stat','remove','stat']);
});

test('browser retries an interrupted upload with the same request ID and prepared bytes',async t=>{
 const png=await readFile(new URL('../dist/assets/favicon-32.png',import.meta.url));
 const file=new File([png],'retry.png',{type:'image/png'}),priorBitmap=globalThis.createImageBitmap,priorXHR=globalThis.XMLHttpRequest;
 t.after(()=>{if(priorBitmap)globalThis.createImageBitmap=priorBitmap;else delete globalThis.createImageBitmap;if(priorXHR)globalThis.XMLHttpRequest=priorXHR;else delete globalThis.XMLHttpRequest;});
 globalThis.createImageBitmap=async()=>({width:32,height:32,close(){}});
 const requests=[];
 globalThis.XMLHttpRequest=class {
  headers={};upload={};
  open(){}
  setRequestHeader(key,value){this.headers[key]=value;}
  send(bytes){requests.push({bytes,headers:this.headers});if(requests.length===1){this.onerror();return;}
   this.status=201;this.response={id:'fixture'};this.onload();}
 };
 const db={auth:{getSession:async()=>({data:{session:{access_token:'fixture',user:{id:'editor'}}}})}};
 assert.deepEqual(await uploadVacancyImage(db,'11000000-0000-4000-8000-000000000001',file,()=>{}),{id:'fixture'});
 assert.equal(requests.length,2);assert.equal(requests[0].bytes,requests[1].bytes);
 assert.match(requests[0].headers['X-Jobs-Upload-Id'],/^[0-9a-f-]{36}$/);
 assert.equal(requests[0].headers['X-Jobs-Upload-Id'],requests[1].headers['X-Jobs-Upload-Id']);
});

test('R2 readiness verifies a successful PUT and reuses an acknowledged reservation on retry',async()=>{
 const api='https://supabase.example.test',id='11000000-0000-4000-8000-000000000001',requestId='12000000-0000-4000-8000-000000000001';
 const bytes=new Uint8Array([1,2,3]),ref={provider:'r2',bucket:'garyjobs-r2-vacancy-images',key:id};
 let state='pending',sha256,uploads=0,actual=bytes;
 const handler=vacancyImageHandler({
  url:api,publishableKey:'publishable',serviceKey:'server',cleanupKey:'fixture',
  prepareImage:async()=>({bytes,type:'image/webp',width:32,height:32}),
  storage:{
   async upload(){uploads++;return {ref,etag:'"fixture"'};},
   async stat(){return {ref,sizeBytes:3,contentType:'image/webp',id:null,version:null,etag:'"fixture"'};},
   async download(){return new Response(actual).body;}
  },
  async fetcher(url,options){
   if(url.endsWith('/jobs_capabilities'))return Response.json({edit:true});
   if(url.endsWith('/jobs_vacancy_image_reserve_retry')){
    const payload=JSON.parse(options.body);assert.equal(payload.p_request_id,requestId);
    if(!sha256)sha256=payload.p_sha256;else assert.equal(payload.p_sha256,sha256);
    assert.match(sha256,/^[a-f0-9]{64}$/);
    return Response.json({id,...ref,state,sha256,mime_type:'image/webp',size_bytes:3,object_id:null,version:null,etag:state==='ready'?'"fixture"':null});
   }
   if(url.endsWith('/jobs_vacancy_image_ready_managed')){state='ready';return Response.json(true);}
   assert.fail(url);
  }
 });
 const send=()=>handler(new Request(api+'/?vacancy='+id,{method:'POST',body:bytes,headers:{authorization:'Bearer editor','content-type':'image/webp','x-jobs-upload-id':requestId}}));
 assert.equal((await send()).status,201);assert.equal((await send()).status,201);
 assert.equal(uploads,1,'a successful reservation retry cannot upload a duplicate');
 actual=new Uint8Array([1,2,4]);
 assert.equal((await send()).status,502,'same-sized different bytes must fail verification');
});

test('abandoned R2 vacancy images go to quarantine; explicit forget continues direct deletion',async()=>{
 const api='https://supabase.example.test',id='11000000-0000-4000-8000-000000000001';
 const ref={provider:'r2',bucket:'garyjobs-r2-vacancy-images',key:id};
 const claim={id,...ref,mime_type:'image/webp',size_bytes:3,object_id:null,version:null,etag:'opaque',claim_token:'12000000-0000-4000-8000-000000000001'};
 let present=true,quarantined=0,removed=0,confirmed=0;
 const handler=vacancyImageHandler({url:api,publishableKey:'fixture',serviceKey:'fixture',cleanupKey:'fixture',
  storage:{async stat(){if(!present)throw new StorageOperationError('not_found');return {ref,sizeBytes:3,contentType:'image/webp',id:null,version:null,etag:'opaque'};},
    async remove(){removed++;present=false;}},
  quarantine:async asset=>{assert.equal(asset.delete_kind,'cleanup');quarantined++;present=false;return true;},
  fetcher:async url=>{
    if(url.endsWith('/jobs_vacancy_image_cleanup_claim_managed'))return Response.json([{...claim,delete_kind:'cleanup'}]);
    if(url.endsWith('/jobs_vacancy_image_forget_managed'))return Response.json({...claim,delete_kind:'forget'});
    if(url.endsWith('/jobs_vacancy_image_cleanup_allowed'))return Response.json(true);
    if(url.endsWith('/jobs_vacancy_image_cleanup_finish_managed')){confirmed++;return Response.json(true);}
    throw new Error('Unexpected RPC');
  }});
 const clean=await handler(new Request(api+'/?cleanup=1',{method:'POST',headers:{'x-jobs-cleanup-key':'fixture'}}));
 assert.equal(clean.status,200);assert.equal(quarantined,1);assert.equal(removed,0);
 present=true;
 const forget=await handler(new Request(api+'/?forget='+id,{method:'POST',headers:{authorization:'Bearer fixture'}}));
 assert.equal(forget.status,200);assert.equal(quarantined,1);assert.equal(removed,1);assert.equal(confirmed,2);
});

test('a published R2 photo is answered with a short R2 link, and its bytes never pass through the function',async()=>{
 const api='https://supabase.example.test',id='11000000-0000-4000-8000-000000000001',link='https://r2.example.test/signed';
 const asset={id,key:id,mime_type:'image/webp',size_bytes:3,object_id:null,version:null,etag:'opaque'};
 let provider='r2',storedEtag='opaque',live=true;
 const signed=[];
 const handler=vacancyImageHandler({url:api,publishableKey:'publishable',serviceKey:'server',cleanupKey:'disabled-test',
  storage:{
   async stat(ref){return {ref,sizeBytes:3,contentType:'image/webp',id:null,version:null,etag:storedEtag};},
   async signDownload(ref,options){signed.push([ref.key,options]);return link;},
   async download(ref){assert.equal(ref.provider,'supabase','R2 bytes must not be read for a visitor');return new Response(new Uint8Array([1,2,3])).body;},
  },
  async fetcher(url){assert.ok(url.endsWith('/jobs_vacancy_image_published_reference'));return Response.json(live?{...asset,provider,bucket:provider+'-photos'}:null);},
 });
 const get=(init)=>handler(new Request(api+'/?image='+id,init));

 const answer=await get();
 assert.equal(answer.status,302);assert.equal(answer.headers.get('location'),link);
 assert.equal((await answer.arrayBuffer()).byteLength,0);
 assert.deepEqual(signed,[[id,{expiresInSeconds:600}]]);
 assert.equal(answer.headers.get('cache-control'),'private, max-age=300','a remembered link still works when it is reused');
 assert.equal(answer.headers.get('etag'),null,'the link must not be revalidated after it expires');

 const known=await get({headers:{'if-none-match':`"${id}"`}});
 assert.equal(known.status,304,'a photo the browser already has is not downloaded again');
 const head=await get({method:'HEAD'});
 assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),'3');

 storedEtag='replaced';
 assert.equal((await get()).status,503,'a replaced R2 file gets no link');
 storedEtag='opaque';live=false;
 assert.equal((await get()).status,404,'an unpublished photo gets no link');
 assert.equal(signed.length,1);

 live=true;provider='supabase';
 const older=await get();
 assert.equal(older.status,200);assert.equal((await older.arrayBuffer()).byteLength,3);
});

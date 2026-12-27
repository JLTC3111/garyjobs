import test from 'node:test';
import assert from 'node:assert/strict';
import {createStorage,storageRef,StorageOperationError} from '../supabase/functions/_shared/storage/index.mjs';
import {jobsConfig} from '../dist/jobs-config.js';
import {stagingConfig,validateTransport,seedFixture,verifyFixture,cleanupFixture,validateManifest,createStagingApi} from '../scripts/validate-vacancy-storage-staging.mjs';

const environment={
  JOBS_STAGE_PROJECT_REF:'abcdefghijklmnopqrst', JOBS_STAGE_SUPABASE_URL:'https://abcdefghijklmnopqrst.supabase.co',
  JOBS_STAGE_R2_ACCOUNT_ID:'0123456789abcdef0123456789abcdef', JOBS_STAGE_R2_BUCKET:'jobs-vacancy-images-staging',
  JOBS_STAGE_SUPABASE_SERVICE_ROLE_KEY:'fixture-service', JOBS_STAGE_SUPABASE_PUBLISHABLE_KEY:'fixture-public',
  JOBS_STAGE_R2_ACCESS_KEY_ID:'fixture-access', JOBS_STAGE_R2_SECRET_ACCESS_KEY:'fixture-secret',
  JOBS_STAGE_OWNER_ACCESS_TOKEN:'fixture-owner', JOBS_STAGE_DENIED_ACCESS_TOKEN:'fixture-denied',
};
const config=stagingConfig(environment,'verify');
const ids=Array.from({length:6},(_,index)=>`11000000-0000-4000-8000-${String(index+1).padStart(12,'0')}`);
const samples=[{bytes:new Uint8Array([1,2,3]),mime:'image/png'},{bytes:new Uint8Array([4,5]),mime:'image/png'}];
const bucketFor=provider=>provider==='supabase'?'jobs-vacancy-images':config.r2Bucket;

function fixtureStorage() {
  const objects=new Map(), operations=[];
  const key=ref=>`${ref.provider}/${ref.bucket}/${ref.key}`;
  const read=ref=>{const item=objects.get(key(ref));if(!item)throw new StorageOperationError('not_found');return item;};
  const signed=ref=>ref.provider==='supabase'
    ? `${config.origin}/storage/v1/object/sign/${ref.bucket}/${ref.key}?token=fixture`
    : `${config.r2Origin}/${ref.bucket}/${ref.key}?X-Amz-Signature=fixture`;
  const adapter={
    async upload(ref,bytes,options){operations.push(['put',key(ref)]);if(objects.has(key(ref)))throw new StorageOperationError('conflict');objects.set(key(ref),{bytes,mime:options.contentType});return {ref};},
    async stat(ref){const item=read(ref);return {ref,sizeBytes:item.bytes.length,contentType:item.mime,id:null,version:null,etag:'fixture'};},
    async download(ref){return new Response(read(ref).bytes).body;},
    async signDownload(ref){read(ref);return signed(ref);},
    async copy(source,destination){operations.push(['copy',key(destination)]);objects.set(key(destination),read(source));return {ref:destination};},
    async remove(ref){operations.push(['delete',key(ref)]);return {ref,acknowledged:objects.delete(key(ref))};},
  };
  const storage=createStorage({adapters:{supabase:adapter,r2:adapter},buckets:['supabase','r2'].map(provider=>({provider,bucket:bucketFor(provider),publicRead:false}))});
  async function fetcher(input) {
    const url=new URL(input),provider=url.origin===config.origin?'supabase':'r2';
    assert.ok([config.origin,config.r2Origin].includes(url.origin));
    if(!url.searchParams.has('token')&&!url.searchParams.has('X-Amz-Signature'))return new Response(null,{status:403});
    const ref=storageRef(provider,bucketFor(provider),url.pathname.split('/').at(-1));
    const item=read(ref);return new Response(item.bytes,{headers:{'content-type':item.mime}});
  }
  return {storage,objects,operations,fetcher,signed,key};
}

test('staging configuration requires an explicit non-production project and separate verification account',()=>{
  assert.equal(config.projectRef,environment.JOBS_STAGE_PROJECT_REF);
  const production=new URL(jobsConfig.supabaseUrl);
  assert.throws(()=>stagingConfig({...environment,JOBS_STAGE_PROJECT_REF:production.hostname.split('.')[0],JOBS_STAGE_SUPABASE_URL:production.origin},'transport'),/production project/);
  assert.throws(()=>stagingConfig({...environment,JOBS_STAGE_SUPABASE_URL:'https://other.example'},'transport'),/exact isolated/);
  assert.throws(()=>stagingConfig({...environment,JOBS_STAGE_DENIED_ACCESS_TOKEN:environment.JOBS_STAGE_OWNER_ACCESS_TOKEN},'verify'),/separate authenticated/);
});

test('staging API sends credentials only to the configured project and uses caller-scoped workflow requests',async()=>{
  const requests=[];
  const api=createStagingApi(config,async(url,options)=>{
    assert.equal(url.origin,config.origin);assert.equal(options.redirect,'error');requests.push({url,options});
    if(url.pathname.endsWith('/jobs_cms_entries'))return Response.json([{id:ids[1],version:1}]);
    if(url.pathname.endsWith('/jobs_public_content'))return Response.json([]);
    if(url.pathname.endsWith('/jobs_capabilities'))return Response.json({edit:true});
    if(url.pathname.endsWith('/jobs-vacancy-image'))return Response.json({id:ids[2],width:32,height:32,unexpected:'discarded'},{status:201});
    throw Error('Unexpected staging request');
  });
  assert.equal((await api.rpc('jobs_capabilities')).edit,true);
  assert.equal((await api.draft(ids[1])).id,ids[1]);assert.equal(await api.live(ids[1]),null);
  assert.deepEqual(await api.upload(ids[1],samples[0]),{id:ids[2],width:32,height:32});
  assert.equal(requests[0].options.headers.authorization,'Bearer fixture-owner');
  assert.equal(requests[2].options.headers.authorization,undefined);
  assert.equal(requests[3].url.searchParams.get('vacancy'),ids[1]);
  assert.equal(requests[3].options.headers['content-type'],'image/png');
  assert.deepEqual(requests[3].options.body,samples[0].bytes);
});

test('provider smoke validates distinct objects, copies, signed reads and confirmed disposal',async()=>{
  const f=fixtureStorage();let index=0;
  const result=await validateTransport({config,storage:f.storage,samples,fetcher:f.fetcher,newId:()=>ids[index++]});
  assert.deepEqual(result,{providers:2,signedDownloads:2,copies:2,isolatedRemoval:true,cleanupConfirmed:true});
  assert.equal(f.objects.size,0);
  assert.equal(f.operations.filter(([operation])=>operation==='delete').length,4);
});

test('provider smoke preserves pre-existing objects and cleans up its own partial fixture',async()=>{
  const f=fixtureStorage(),occupied=storageRef('r2',config.r2Bucket,ids[0]);
  await f.storage.upload(occupied,samples[0].bytes,{contentType:samples[0].mime});
  let index=0;
  await assert.rejects(()=>validateTransport({config,storage:f.storage,samples,fetcher:f.fetcher,newId:()=>ids[index++]}),/already exists/);
  assert.equal(f.operations.some(([operation])=>operation==='delete'),false);
  const partial=fixtureStorage();index=0;
  await assert.rejects(()=>validateTransport({config,storage:partial.storage,samples,fetcher:()=>new Response(null,{status:503}),newId:()=>ids[index++]}),/Signed download/);
  assert.equal(partial.objects.size,0);
});

function fixtureWorkflow() {
  const f=fixtureStorage(),images=new Map();let draft,live=null,provider='supabase',index=2;
  const gallery=record=>record?.data?.vacancy_images || [];
  const contains=(record,id)=>gallery(record).some(image=>image.id===id);
  const state=record=>structuredClone(record);
  const api={
    async rpc(name,args,actor='owner'){
      if(name==='jobs_capabilities')return actor==='owner'?{edit:true,publish:true,media:true}:{edit:false};
      if(name==='jobs_vacancy_image_preview_reference'){
        const image=images.get(args.p_image_id);return image?{id:image.id,key:image.id,provider:image.ref.provider,bucket:image.ref.bucket}:null;
      }
      if(name==='jobs_vacancy_removed_images_managed')return [...images.values()].filter(image=>image.vacancyId===args.p_vacancy_id&&!contains(draft,image.id)).map(image=>({id:image.id}));
      throw Error('Unexpected fixture RPC');
    },
    async draft(id){assert.equal(id,draft.id);return state(draft);},
    async live(id){assert.equal(id,draft.id);return live?state(live):null;},
    async save(record,version){
      assert.equal(version,draft?.version ?? null);
      draft={...state(record),id:ids[1],version:(draft?.version||0)+1,status:'draft'};return state(draft);
    },
    async transition(record,status){assert.equal(record.version,draft.version);draft={...draft,status,version:draft.version+1};live=status==='published'?state(draft):null;return state(draft);},
    async upload(vacancy,sample){
      const id=ids[index++],ref=storageRef(provider,bucketFor(provider),id);
      await f.storage.upload(ref,sample.bytes,{contentType:sample.mime});
      images.set(id,{id,ref,vacancyId:vacancy});return {id,width:32,height:32};
    },
    async edge(query,actor='anon',options={}){
      if(query.vacancy)return new Response(null,{status:403});
      if(query.preview){
        if(actor!=='owner')return new Response(null,{status:actor==='anon'?401:403});
        const image=images.get(query.preview);return image?Response.json({url:f.signed(image.ref)}):new Response(null,{status:404});
      }
      if(query.forget){
        if(actor!=='owner')return new Response(null,{status:403});
        if(contains(draft,query.forget)||contains(live,query.forget))return new Response(null,{status:409});
        const image=images.get(query.forget);assert.ok(image);await f.storage.remove(image.ref);images.delete(query.forget);return Response.json({id:query.forget});
      }
      const image=images.get(query.image);
      if(!image||!contains(live,query.image))return new Response(null,{status:404});
      const info=await f.storage.stat(image.ref),etag=`"${image.id}"`;
      if(options.headers?.['if-none-match']===etag)return new Response(null,{status:304});
      if(image.ref.provider==='r2'&&options.method!=='HEAD'){
        assert.equal(options.redirect,'manual');
        return new Response(null,{status:302,headers:{location:f.signed(image.ref)}});
      }
      const headers={etag,'content-type':info.contentType,'content-length':String(info.sizeBytes)};
      return new Response(options.method==='HEAD'?null:await f.storage.download(image.ref),{headers});
    },
  };
  return {...f,api,images,selectR2:()=>{provider='r2';},current:()=>draft,published:()=>live};
}

test('two-stage fixture runner verifies mixed publication, removes R2 and safely archives the fixture',async()=>{
  const f=fixtureWorkflow(),snapshots=[];
  const persist=async manifest=>snapshots.push(structuredClone(manifest));
  const context={...f,config,persist};
  const manifest=await seedFixture({...context,sample:samples[0],newId:()=>ids[0]});
  assert.equal(manifest.phase,'seeded');assert.equal(manifest.images[0].provider,'supabase');assert.equal(f.published(),null);
  f.selectR2();
  await verifyFixture({...context,manifest,sample:samples[1]});
  assert.equal(manifest.phase,'complete');assert.equal(f.current().status,'archived');assert.equal(f.published(),null);
  assert.equal(f.objects.size,0);assert.equal(f.images.size,0);
  assert.ok(manifest.images.every(image=>image.deleted));
  assert.equal(JSON.stringify(snapshots).includes(environment.JOBS_STAGE_OWNER_ACCESS_TOKEN),false);
});

test('fixture cleanup refuses a manifest that targets another project or unrelated image',async()=>{
  const f=fixtureWorkflow(),persist=async()=>{};
  const manifest=await seedFixture({...f,config,persist,sample:samples[0],newId:()=>ids[0]});
  assert.throws(()=>validateManifest(config,{...manifest,projectRef:'different-project'}),/does not match/);
  const unexpected={id:ids[5],provider:'r2',bucket:config.r2Bucket};
  manifest.images.push(unexpected);
  await assert.rejects(()=>cleanupFixture({...f,config,persist,manifest}),/not in the exact fixture/);
  assert.equal(f.operations.some(([op,path])=>op==='delete'&&path.endsWith(ids[5])),false);
});

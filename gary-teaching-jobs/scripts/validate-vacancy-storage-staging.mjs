// Explicit staging-only smoke commands. No environment setup or provider switch
// is performed here. The workflow uses the deployed Jobs API and isolated fixtures.
import {createStorage, createSupabaseAdapter, storageRef} from '../supabase/functions/_shared/storage/index.mjs';
import {createR2Adapter} from '../supabase/functions/_shared/storage/r2.mjs';
import {productionUrl} from './jobs-deployment-config.mjs';
import {emptyEntry} from '../dist/cms-foundation/content.js';

const supabaseBucket = 'jobs-vacancy-images';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxImageBytes = 4 * 1024 * 1024;

export class StagingValidationError extends Error {
  constructor(message) { super(message); this.name = 'StagingValidationError'; }
}

function check(condition, message) {
  if (!condition) throw new StagingValidationError(message);
}

export function stagingConfig(env, mode) {
  const get = name => env[`JOBS_STAGE_${name}`];
  const projectRef = get('PROJECT_REF');
  const origin = `https://${projectRef}.supabase.co`;
  check(/^[a-z0-9]{20}$/.test(projectRef || '') && get('SUPABASE_URL') === origin, 'Set the exact isolated staging project reference and canonical Supabase URL.');
  check(origin !== productionUrl, 'The configured Jobs production project is excluded from this staging tool.');
  const accountId = get('R2_ACCOUNT_ID');
  const r2Bucket = get('R2_BUCKET');
  const jurisdiction = get('R2_JURISDICTION') || 'default';
  check(/^[a-f0-9]{32}$/.test(accountId || '') && /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(r2Bucket || '') &&
    ['default','eu','us','fedramp'].includes(jurisdiction), 'Set the dedicated staging R2 account, bucket and jurisdiction.');
  const config = {projectRef, origin, accountId, r2Bucket, jurisdiction,
    r2Origin:`https://${accountId}${jurisdiction === 'default' ? '' : `.${jurisdiction}`}.r2.cloudflarestorage.com`,
    serviceKey:get('SUPABASE_SERVICE_ROLE_KEY'), publishableKey:get('SUPABASE_PUBLISHABLE_KEY'),
    accessKeyId:get('R2_ACCESS_KEY_ID'), secretAccessKey:get('R2_SECRET_ACCESS_KEY'),
    ownerToken:get('OWNER_ACCESS_TOKEN'), deniedToken:get('DENIED_ACCESS_TOKEN'),
  };
  check(config.serviceKey && config.publishableKey && config.accessKeyId && config.secretAccessKey, 'Configure staging storage credentials in the environment.');
  if (mode !== 'transport') check(config.ownerToken, 'Provide a current staging Jobs protected-owner access token.');
  if (mode === 'verify') check(config.deniedToken && config.deniedToken !== config.ownerToken, 'Provide a separate authenticated staging account without CMS edit privileges.');
  return config;
}

function refFor(config, provider, key) {
  return storageRef(provider, provider === 'supabase' ? supabaseBucket : config.r2Bucket, key);
}

async function statOrMissing(storage, ref) {
  try { return await storage.stat(ref); } catch (error) {
    if (error?.code === 'not_found') return null;
    throw error;
  }
}

async function boundedBytes(stream, limit = maxImageBytes) {
  check(stream, 'A file body was missing.');
  const reader = stream.getReader(), parts = [];
  let size = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); throw new StagingValidationError('The returned fixture exceeded its size limit.'); }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part,offset);offset+=part.byteLength; }
  return bytes;
}

function sameBytes(actual, expected) {
  return actual.length === expected.length && actual.every((byte,index) => byte === expected[index]);
}

function signedLocation(config, ref, value) {
  const url = new URL(value);
  const valid = ref.provider === 'supabase'
    ? url.origin === config.origin && url.pathname === `/storage/v1/object/sign/${supabaseBucket}/${ref.key}` && url.searchParams.has('token')
    : url.origin === config.r2Origin && url.pathname === `/${ref.bucket}/${ref.key}` && url.searchParams.has('X-Amz-Signature');
  check(valid && !url.username && !url.password && !url.hash, 'A signed grant resolved outside its reserved staging object.');
  return url;
}

async function verifyBytes(storage, ref, expected, mime) {
  const info = await storage.stat(ref);
  check(info.sizeBytes === expected.length && info.contentType === mime, 'Stored fixture metadata does not match.');
  check(sameBytes(await boundedBytes(await storage.download(ref), expected.length), expected), 'Stored fixture bytes do not match.');
}

// Same UUID in both providers plus independent copies. Reconcile and clean up
// only the exact new fixture objects, including uncertain write responses.
export async function validateTransport({config, storage, samples, fetcher, newId = () => crypto.randomUUID()}) {
  const key = newId(), copyKey = newId();
  check(uuid.test(key) && uuid.test(copyKey) && key !== copyKey, 'Invalid fixture keys.');
  const fixtures = ['supabase','r2'].map((provider,index) => ({
    ref:refFor(config,provider,key), copy:refFor(config,provider,copyKey), ...samples[index],
  }));
  for (const fixture of fixtures) {
    check(await statOrMissing(storage,fixture.ref) === null && await statOrMissing(storage,fixture.copy) === null, 'A generated fixture key already exists.');
  }
  const attempted = [], pending = [];
  try {
    for (const fixture of fixtures) {
      const {ref,bytes,mime,copy} = fixture;
      attempted.push({...fixture,ref});
      await storage.upload(ref,bytes,{contentType:mime,cacheSeconds:0});
      await verifyBytes(storage,ref,bytes,mime);
      const signed = signedLocation(config,ref,await storage.signDownload(ref,{expiresInSeconds:120}));
      const delivered = await fetcher(signed,{redirect:'error'});
      check(delivered.ok && sameBytes(await boundedBytes(delivered.body,bytes.length),bytes), 'Signed download did not return the fixture.');
      const unsigned=ref.provider==='supabase' ? new URL(`/storage/v1/object/public/${ref.bucket}/${ref.key}`,config.origin)
        : new URL(`/${ref.bucket}/${ref.key}`,config.r2Origin);
      const denied=await fetcher(unsigned,{redirect:'error'});
      await denied.body?.cancel();
      check([400,401,403,404].includes(denied.status),'An unsigned storage request was not denied.');
      let conflict = false;
      try { await storage.upload(ref,bytes,{contentType:mime,cacheSeconds:0}); } catch (error) { conflict = error?.code === 'conflict'; }
      check(conflict,'A repeated write did not return the expected create-only conflict.');
      await verifyBytes(storage,ref,bytes,mime);
      attempted.push({...fixture,ref:copy});
      await storage.copy(ref,copy);
      await verifyBytes(storage,copy,bytes,mime);
    }
    await storage.remove(fixtures[1].ref);
    check(await statOrMissing(storage,fixtures[1].ref) === null,'R2 fixture removal is unconfirmed.');
    await verifyBytes(storage,fixtures[0].ref,fixtures[0].bytes,fixtures[0].mime);
  } finally {
    for (const {ref,bytes,mime} of attempted.reverse()) {
      try {
        if (await statOrMissing(storage,ref)) {
          await verifyBytes(storage,ref,bytes,mime);
          await storage.remove(ref).catch(()=>null);
          check(await statOrMissing(storage,ref) === null,'Fixture cleanup is unconfirmed.');
        }
      } catch { pending.push(`${ref.provider}/${ref.bucket}/${ref.key}`); }
    }
    check(!pending.length,`Fixture cleanup requires review: ${pending.join(', ')}`);
  }
  return {providers:2, signedDownloads:2, copies:2, isolatedRemoval:true, cleanupConfirmed:true};
}

function single(data, label) {
  const row = Array.isArray(data) && data.length === 1 ? data[0] : data;
  check(row && typeof row === 'object' && !Array.isArray(row),`${label} returned an unexpected response.`);
  return row;
}

export function createStagingApi(config, fetcher) {
  async function request(path, actor, init = {}) {
    const token = actor === 'owner' ? config.ownerToken : actor === 'denied' ? config.deniedToken : null;
    const headers = {apikey:config.publishableKey,...init.headers,...(token ? {authorization:`Bearer ${token}`} : {})};
    return fetcher(new URL(path,config.origin),{...init,headers,redirect:init.redirect ?? 'error'});
  }
  async function json(response,label) {
    check(response.ok,`${label} failed (HTTP ${response.status}).`);
    return response.json();
  }
  const rpc = (name,args={},actor='owner') => request(`/rest/v1/rpc/${name}`,actor,{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(args),
  }).then(response=>json(response,name));
  const edge = (query,actor='anon',init={}) => request(`/functions/v1/jobs-vacancy-image?${new URLSearchParams(query)}`,actor,init);
  return {rpc,edge,
    async draft(id) { return single(await json(await request(`/rest/v1/jobs_cms_entries?select=*&id=eq.${id}`,'owner'),'Fixture draft'),'Fixture draft'); },
    async live(id) {
      const rows=await json(await request(`/rest/v1/jobs_public_content?select=id,slug,data&id=eq.${id}`,'anon'),'Public fixture');
      check(Array.isArray(rows) && rows.length<=1,'Public fixture lookup returned an unexpected response.');
      return rows[0] || null;
    },
    async save(record,version) { return single(await rpc('jobs_cms_save',{p_record:record,p_expected_version:version}),'Save fixture'); },
    async transition(record,status) { return single(await rpc('jobs_cms_transition',{p_id:record.id,p_status:status,p_expected_version:record.version}),'Transition fixture'); },
    async upload(vacancy,sample) {
      const response=await edge({vacancy},'owner',{method:'POST',headers:{'content-type':sample.mime},body:sample.bytes});
      check(response.status===201,`Fixture upload failed (HTTP ${response.status}).`);
      const image=await response.json();
      check(uuid.test(image.id || '') && Number.isInteger(image.width) && Number.isInteger(image.height),'Invalid fixture image receipt.');
      return {id:image.id,width:image.width,height:image.height};
    },
  };
}

function gallery(record) {
  const images=record?.data?.vacancy_images;
  check((images==null || Array.isArray(images)) && !record?.data?.vacancy_image,'The fixture has an unexpected gallery format.');
  return images || [];
}
function marker(runId) { return `Storage staging fixture ${runId}`; }
function fixtureRecord(record, manifest) {
  check(record.id === manifest.vacancyId && record.slug === `storage-smoke-${manifest.runId}` && record.title_en === marker(manifest.runId),'The vacancy does not match the staging fixture manifest.');
  check(gallery(record).every(item=>manifest.images.some(image=>image.id===item.id)),'The vacancy contains an unexpected image.');
  return record;
}

async function checkRoles(api, denied = false) {
  const owner = await api.rpc('jobs_capabilities');
  check(owner?.edit===true && owner?.publish===true && owner?.media===true,'The owner fixture lacks the required Jobs permissions.');
  if (denied) check((await api.rpc('jobs_capabilities',{},'denied'))?.edit === false,'The denied account must lack Jobs CMS editing access.');
}

export function validateManifest(config, manifest) {
  check(manifest?.version === 1 && manifest.projectRef === config.projectRef && manifest.r2Bucket === config.r2Bucket &&
    uuid.test(manifest.runId || '') && uuid.test(manifest.vacancyId || '') && Array.isArray(manifest.images) &&
    ['creating','seeded','validating','complete'].includes(manifest.phase) && manifest.images.length <= 2 && new Set(manifest.images.map(image=>image.id)).size === manifest.images.length &&
    manifest.images.every(image=>uuid.test(image.id || '') && (image.provider===undefined && image.bucket===undefined ||
      ['supabase','r2'].includes(image.provider) && image.bucket===refFor(config,image.provider,image.id).bucket)),
    'The fixture manifest does not match this staging target.');
  return manifest;
}

async function storeImage({api,config,manifest,persist,sample,expectedProvider}) {
  const uploaded=await api.upload(manifest.vacancyId,sample);
  const image={...uploaded};
  manifest.images.push(image);
  await persist(manifest);
  const observed=await api.rpc('jobs_vacancy_image_preview_reference',{p_image_id:image.id});
  check(observed?.id===image.id && observed.key===image.id && ['supabase','r2'].includes(observed.provider),'The uploaded fixture has an invalid persisted locator.');
  image.provider=observed.provider;image.bucket=observed.bucket;
  await persist(manifest);
  check(observed.provider===expectedProvider && observed.bucket===refFor(config,expectedProvider,image.id).bucket,'The staging provider setting did not select the expected bucket.');
  return image;
}

function galleryImage(image,index) {
  return {id:image.id,width:image.width,height:image.height,alt_en:`Staging photo ${index+1}`,alt_vi:`Ảnh thử nghiệm ${index+1}`,cover:index===0};
}

async function saveGallery(api, record, images) {
  return api.save({...record,data:{...record.data,vacancy_images:images.map(galleryImage)}},record.version);
}

async function previewBytes({api,config,storage,fetcher,image}) {
  const ref=refFor(config,image.provider,image.id);
  const info=await storage.stat(ref);
  check(Number.isInteger(info.sizeBytes) && info.sizeBytes>0 && info.sizeBytes<=maxImageBytes,'The stored image exceeds the fixture size limit.');
  const expected=await boundedBytes(await storage.download(ref),info.sizeBytes);
  const response=await api.edge({preview:image.id},'owner',{method:'POST'});
  check(response.ok,'Authorized staff preview failed.');
  const url=signedLocation(config,ref,(await response.json()).url);
  const signed=await fetcher(url,{redirect:'error'});
  check(signed.ok && sameBytes(await boundedBytes(signed.body,expected.length),expected),'Signed preview bytes do not match the stored object.');
  return {expected,info};
}

export async function seedFixture({api,config,storage,fetcher,persist,sample,newId=()=>crypto.randomUUID()}) {
  await checkRoles(api);
  const runId=newId();check(uuid.test(runId),'Invalid fixture identifier.');
  const manifest={version:1,projectRef:config.projectRef,r2Bucket:config.r2Bucket,runId,vacancyId:null,images:[],phase:'creating'};
  await persist(manifest);
  const record=await api.save({...emptyEntry('vacancy'),slug:`storage-smoke-${runId}`,title_en:marker(runId),body_en:'Disposable staging validation vacancy.',
    data:{employer_name_en:'Staging fixture',category_slug:'public',location_slug:'hanoi',hours:60,contact_email:'storage@example.invalid',closes_on:new Date(Date.now()+7*86400000).toISOString().slice(0,10)}},null);
  check(uuid.test(record.id || ''),'Invalid fixture vacancy receipt.');
  manifest.vacancyId=record.id;await persist(manifest);
  fixtureRecord(record,manifest);
  const image=await storeImage({api,config,manifest,persist,sample,expectedProvider:'supabase'});
  await saveGallery(api,record,[image]);
  check((await api.edge({image:image.id})).status===404,'Unpublished Supabase image is publicly accessible.');
  await previewBytes({api,config,storage,fetcher,image});
  manifest.phase='seeded';await persist(manifest);
  return manifest;
}

async function forgetFixtureImage({api,config,storage,manifest,persist,image}) {
  check(image.provider,'A fixture upload has an unresolved provider. Review the exact image before cleanup.');
  const ref=refFor(config,image.provider,image.id);
  if (!image.deleted) {
    const removed=await api.rpc('jobs_vacancy_removed_images_managed',{p_vacancy_id:manifest.vacancyId});
    check(Array.isArray(removed) && removed.some(item=>item.id===image.id),'The image is not in the exact fixture vacancy removal list.');
    const response=await api.edge({forget:image.id},'owner',{method:'POST'});
    check(response.ok && (await response.json()).id===image.id,'The fixture deletion remains unconfirmed. Retry its managed cleanup.');
    check(await statOrMissing(storage,ref)===null,'The fixture file is still present after permanent deletion.');
    image.deleted=true;await persist(manifest);
  } else {
    check(await statOrMissing(storage,ref)===null,'A previously verified fixture deletion needs review.');
  }
}

export async function cleanupFixture({api,config,storage,manifest,persist}) {
  validateManifest(config,manifest);
  await checkRoles(api);
  let record=fixtureRecord(await api.draft(manifest.vacancyId),manifest);
  const live=await api.live(record.id);
  if (live) { fixtureRecord({...record,...live},manifest);record=await api.transition(record,'archived'); }
  if (gallery(record).length) record=await saveGallery(api,record,[]);
  for (const image of manifest.images) {
    await forgetFixtureImage({api,config,storage,manifest,persist,image});
  }
  if(record.status!=='archived')await api.transition(record,'archived');
  check(!await api.live(record.id),'The staging fixture is still published.');
  manifest.phase='complete';await persist(manifest);
  return manifest;
}

export async function verifyFixture({api,config,storage,fetcher,manifest,persist,sample}) {
  validateManifest(config,manifest);
  check(manifest.phase==='seeded' && manifest.images.length===1 && manifest.images[0].provider==='supabase','Seed a Supabase fixture first. An interrupted run must be cleaned up before restarting.');
  await checkRoles(api,true);
  let record=fixtureRecord(await api.draft(manifest.vacancyId),manifest);
  const legacy=manifest.images[0];
  check(record.status==='draft' && !await api.live(record.id) && gallery(record).length===1 && gallery(record)[0].id===legacy.id,'The fixture draft no longer matches its original gallery.');
  manifest.phase='validating';await persist(manifest);
  const next=await storeImage({api,config,manifest,persist,sample,expectedProvider:'r2'});
  record=await saveGallery(api,record,[legacy,next]);
  const legacyPreview=await previewBytes({api,config,storage,fetcher,image:legacy});
  const r2Preview=await previewBytes({api,config,storage,fetcher,image:next});
  for (const image of [legacy,next]) {
    check((await api.edge({image:image.id})).status===404,'A draft photo is publicly available.');
    check((await api.edge({preview:image.id},'anon',{method:'POST'})).status===401,'Anonymous staff preview was accepted.');
    check([401,403].includes((await api.edge({preview:image.id},'denied',{method:'POST'})).status),'Unauthorized staff preview was accepted.');
  }
  check([401,403].includes((await api.edge({vacancy:record.id},'denied',{method:'POST',headers:{'content-type':sample.mime},body:sample.bytes})).status),'Unauthorized upload was accepted.');
  try {
    record=await api.transition(record,'published');
    for (const [image,result] of [[legacy,legacyPreview],[next,r2Preview]]) {
      let response=await api.edge({image:image.id},'anon',{redirect:'manual'});
      if(image===next) {
        check(response.status===302 && !response.headers.get('etag'),'The published R2 image was not delivered as a temporary link.');
        response=await fetcher(signedLocation(config,refFor(config,image.provider,image.id),response.headers.get('location')),{redirect:'error'});
      }
      check(response.ok && response.headers.get('content-type')===result.info.contentType && sameBytes(await boundedBytes(response.body,result.expected.length),result.expected),'Published image bytes or MIME do not match.');
      const head=await api.edge({image:image.id},'anon',{method:'HEAD'});
      const etag=head.headers.get('etag');
      check(head.ok && Number(head.headers.get('content-length'))===result.info.sizeBytes,'Published image HEAD metadata is incorrect.');
      check(etag && (await api.edge({image:image.id},'anon',{headers:{'if-none-match':etag}})).status===304,'Published image revalidation failed.');
    }
    check([401,403].includes((await api.edge({forget:next.id},'denied',{method:'POST'})).status),'Unauthorized permanent deletion was accepted.');
    record=await saveGallery(api,record,[legacy]);
    check((await api.edge({image:next.id},'anon',{redirect:'manual'})).status===302,'The live R2 image disappeared before republishing.');
    check((await api.edge({forget:next.id},'owner',{method:'POST'})).status===409,'A published R2 image was eligible for permanent deletion.');
    record=await api.transition(record,'published');
    check((await api.edge({image:next.id})).status===404,'The removed R2 image remains public.');
    await forgetFixtureImage({api,config,storage,manifest,persist,image:next});
    check((await api.edge({image:legacy.id})).status===200,'The retained Supabase image is unavailable.');
    return await cleanupFixture({api,config,storage,manifest,persist});
  } catch (error) {
    // Withdraw only this verified disposable fixture. Keep its manifest for an
    // explicit cleanup/retry if a provider or database outcome is uncertain.
    try {
      const current=fixtureRecord(await api.draft(manifest.vacancyId),manifest);
      const live=await api.live(current.id);
      if(live){fixtureRecord({...current,...live},manifest);await api.transition(current,'archived');}
    } catch { throw new StagingValidationError('Validation failed and withdrawal of the disposable fixture could not be confirmed. Review the recorded manifest.'); }
    throw error;
  }
}

async function main() {
  const [mode,path]=Deno.args;
  check(['transport','seed','verify','cleanup'].includes(mode) && (mode==='transport'||path),'Usage: validate-vacancy-storage-staging.mjs transport | seed <manifest> | verify <manifest> | cleanup <manifest>');
  const names=['PROJECT_REF','SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','SUPABASE_PUBLISHABLE_KEY','R2_ACCOUNT_ID','R2_BUCKET','R2_JURISDICTION','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','OWNER_ACCESS_TOKEN','DENIED_ACCESS_TOKEN'];
  const env=Object.fromEntries(names.map(name=>[`JOBS_STAGE_${name}`,Deno.env.get(`JOBS_STAGE_${name}`)]));
  const config=stagingConfig(env,mode);
  const [{createClient},{AwsClient}]=await Promise.all([import('@supabase/supabase-js'),import('aws4fetch')]);
  const fetcher=(input,init={})=>{
    const signals=[AbortSignal.timeout(20000)];
    const signal=init.signal || (input instanceof Request ? input.signal : null);
    if(signal)signals.push(signal);
    return fetch(input,{...init,redirect:init.redirect ?? 'error',signal:AbortSignal.any(signals)});
  };
  const system=createClient(config.origin,config.serviceKey,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},global:{fetch:fetcher}});
  const {data:bucket,error}=await system.storage.getBucket(supabaseBucket);
  check(!error && bucket?.public===false,'The isolated Supabase vacancy bucket must exist and be private.');
  const r2=createR2Adapter({accountId:config.accountId,jurisdiction:config.jurisdiction,signer:new AwsClient({accessKeyId:config.accessKeyId,secretAccessKey:config.secretAccessKey,service:'s3',region:'auto',retries:0}),fetcher});
  const storage=createStorage({adapters:{supabase:createSupabaseAdapter(system),r2},buckets:[{provider:'supabase',bucket:supabaseBucket,publicRead:false},{provider:'r2',bucket:config.r2Bucket,publicRead:false}]});
  const samples=await Promise.all(['favicon-32.png','favicon-mobile.png'].map(async name=>({bytes:await Deno.readFile(new URL(`../dist/assets/${name}`,import.meta.url)),mime:'image/png'})));
  if(mode==='transport'){console.log(JSON.stringify(await validateTransport({config,storage,fetcher,samples})));return;}
  const api=createStagingApi(config,fetcher);
  let initial=mode==='seed';
  const persist=async manifest=>{
    const body=JSON.stringify(manifest,null,2)+'\n';
    if(initial){await Deno.writeTextFile(path,body,{createNew:true});initial=false;return;}
    const temporary=`${path}.${crypto.randomUUID()}.tmp`;
    await Deno.writeTextFile(temporary,body,{createNew:true});
    try{await Deno.rename(temporary,path);}finally{await Deno.remove(temporary).catch(()=>null);}
  };
  const context={config,storage,api,fetcher,persist};
  if(mode==='seed'){await seedFixture({...context,sample:samples[0]});console.log('Supabase staging fixture seeded.');return;}
  const manifest=validateManifest(config,JSON.parse(await Deno.readTextFile(path)));
  if(mode==='verify')await verifyFixture({...context,manifest,sample:samples[1]});
  else await cleanupFixture({...context,manifest});
  console.log('Staging fixture archived and recorded storage removals verified.');
}

if (globalThis.Deno?.mainModule === import.meta.url) {
  try { await main(); } catch (error) {
    console.error(error instanceof StagingValidationError ? error.message : 'Staging validation did not complete. Review the fixture manifest or provider configuration.');
    Deno.exit(1);
  }
}

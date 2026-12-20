import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';
import {candidateMediaHandler} from '../supabase/functions/jobs-candidate-media/handler.mjs';

const candidate='70000000-0000-4000-8000-000000000001';
const other='70000000-0000-4000-8000-000000000002';
const recruiter='70000000-0000-4000-8000-000000000003';
const editor='70000000-0000-4000-8000-000000000004';
const application='80000000-0000-4000-8000-000000000001';
const pdf='%PDF-1.7 fixture';
const migrations=(await readdir(new URL('../supabase/migrations/',import.meta.url))).filter(file=>file.endsWith('.sql')).sort();

test('private candidate R2 uploads preserve CV attachments, ownership and retryable deletion',async()=>{
  const db=new PGlite(),objects=new Map();
  try{
    await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create schema storage;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,deleted_at timestamptz,is_anonymous boolean default false,banned_until timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select '{}'::jsonb$$;
      grant usage on schema auth,storage to anon,authenticated;
      create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
      create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text,metadata jsonb,user_metadata jsonb);
      alter table storage.objects enable row level security;grant select,insert,update,delete on storage.objects to anon,authenticated;`);
    // Use the real migration chain, including the Jobs-only recruiter predicates.
    for(const file of migrations)await db.exec(await readFile(new URL('../supabase/migrations/'+file,import.meta.url),'utf8'));
    for(const id of [candidate,other,recruiter,editor])await db.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[id,id+'@example.test']);
    for(const id of [candidate,other])await db.query('insert into public.jobs_candidates(id,full_name,email) values($1,$2,$3)',[id,'Candidate',id+'@example.test']);
    await db.query("insert into jobs_private.staff_members(user_id,role) values($1,'recruiter'),($2,'editor')",[recruiter,editor]);
    await db.query('insert into public.jobs_applications(id,candidate_id,vacancy_title,client_request_id) values($1,$2,\'Teaching\',gen_random_uuid())',[application,candidate]);
    const rpc=async(actor,operation,data)=>{
      await db.exec('set role service_role');
      try{return (await db.query('select public.jobs_candidate_media_action($1,$2,$3) result',[actor,operation,data])).rows[0].result;}
      finally{await db.exec('reset role');}
    };
    const key=ref=>ref.bucket+'/'+ref.key;
    const missing=()=>Object.assign(new Error('missing'),{code:'not_found'});
    let failDelete=false,failVerify=false;
    const storage={
      async stat(ref){const item=objects.get(key(ref));if(!item)throw missing();return {sizeBytes:item.bytes.length,contentType:item.type};},
      async upload(ref,bytes,{contentType}){objects.set(key(ref),{bytes:bytes.slice(),type:contentType});},
      async download(ref){const item=objects.get(key(ref));if(!item)throw missing();return new Blob([failVerify?new Uint8Array([0]):item.bytes]).stream();},
      async signDownload(ref){return 'https://example.test/'+key(ref);},
      async remove(ref){if(failDelete)throw new Error('provider unavailable');objects.delete(key(ref));}
    };
    const handle=candidateMediaHandler({namespace:'staging-ref',storage,action:rpc,authenticate:async header=>header?.slice(7)||null});
    const post=(actor,body)=>handle(new Request('https://example.test/media',{method:'POST',headers:{authorization:'Bearer '+actor,'content-type':'application/json'},body:JSON.stringify(body)}));
    const upload=(actor,{kind='cv',id=candidate,app=application,type='application/pdf',body=pdf}={})=>handle(new Request('https://example.test/media',{method:'PUT',headers:{authorization:'Bearer '+actor,'content-type':type,'x-jobs-media-kind':kind,'x-jobs-candidate-id':id,'x-jobs-application-id':app,'x-jobs-file-name':'test.pdf'},body}));
    assert.equal((await upload(candidate)).status,503,'R2 requires explicit activation');
    await db.exec('update jobs_private.candidate_media_settings set enabled=true');
    assert.equal((await upload(other)).status,403);
    assert.equal((await upload(editor)).status,403);
    assert.equal((await upload(candidate,{body:'not a PDF'})).status,400);
    const first=await upload(candidate);assert.equal(first.status,200,await first.clone().text());
    const cv=await first.json();assert.equal(cv.state,'ready');assert.equal(objects.size,1);
    const retry=await upload(candidate);assert.equal(retry.status,200);assert.equal((await retry.json()).id,cv.id);assert.equal(objects.size,1);
    assert.equal((await db.query("select storage_provider from public.jobs_application_documents where candidate_media_id=$1",[cv.id])).rows[0].storage_provider,'r2');
    assert.equal((await post(other,{action:'read',id:cv.id})).status,403);
    assert.equal((await post(recruiter,{action:'read',id:cv.id})).status,200);
    const document=await upload(recruiter,{kind:'document',app:'',body:pdf+' recruiter'});
    assert.equal(document.status,200,await document.clone().text());
    const doc=await document.json();
    assert.equal((await post(candidate,{action:'delete',id:doc.id})).status,403,'candidate cannot delete recruiter files');
    failDelete=true;
    assert.equal((await post(recruiter,{action:'delete',id:cv.id})).status,503);
    assert.equal(objects.size,2);
    assert.equal((await post(candidate,{action:'read',id:cv.id})).status,503);
    failDelete=false;
    assert.equal((await post(recruiter,{action:'delete',id:cv.id})).status,200);
    assert.equal(objects.size,1);
    assert.equal((await db.query('select count(*)::int n from public.jobs_application_documents where candidate_media_id=$1',[cv.id])).rows[0].n,0);
    // Image MIME validation, project isolation, and the newest private portrait.
    const png=new Uint8Array([137,80,78,71,13,10,26,10,42]);
    const image=await upload(candidate,{kind:'portrait',app:'',type:'image/png',body:png});
    assert.equal(image.status,200,await image.clone().text());
    const list=await post(recruiter,{action:'list',candidate_id:candidate});
    assert.match((await list.json()).portrait_url,/garyjobs-r2-profile-photos\/jobs\/staging-ref\/candidates/);
    const portraits=await post(recruiter,{action:'portraits',candidate_ids:[candidate,other]});
    assert.equal((await portraits.json()).length,1);
    assert.equal((await post(other,{action:'portraits',candidate_ids:[candidate]})).status,403);
    // Do not publish a document whose bytes fail read-back. Its reservation
    // survives and becomes retryable after the in-flight lease expires.
    failVerify=true;
    const pending=await upload(candidate,{kind:'document',app:'',body:pdf+' interrupted'});
    assert.equal(pending.status,503);
    const pendingRows=(await (await post(candidate,{action:'list',candidate_id:candidate})).json()).items.filter(row=>row.state==='pending');
    assert.equal(pendingRows.length,1);assert.equal(pendingRows[0].busy,true);
    assert.equal((await post(candidate,{action:'delete',id:pendingRows[0].id})).status,409);
    await db.query("update jobs_private.candidate_media set lease_until=now()-interval '1 minute' where id=$1",[pendingRows[0].id]);
    failVerify=false;
    const recovered=await upload(candidate,{kind:'document',app:'',body:pdf+' interrupted'});
    assert.equal(recovered.status,200);assert.equal((await recovered.json()).id,pendingRows[0].id);
    // Jobs recruiters cannot bypass the existing staff-account visibility rule.
    await db.query("insert into public.jobs_candidates(id,full_name,email) values($1,'Staff candidate',$2)",[editor,editor+'@example.test']);
    assert.equal((await post(recruiter,{action:'list',candidate_id:editor})).status,403);
    await db.query("update jobs_private.staff_members set active=false where user_id=$1",[recruiter]);
    assert.equal((await post(recruiter,{action:'list',candidate_id:candidate})).status,403);
    await db.exec('set role authenticated');
    await assert.rejects(()=>db.query('select public.jobs_candidate_media_action($1,$2,$3)',[candidate,'list',{candidate_id:candidate}]),/permission denied/);
  }finally{await db.close();}
});

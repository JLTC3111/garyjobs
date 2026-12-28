import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {crc32,deflateRawSync} from 'node:zlib';
import {PGlite} from '@electric-sql/pglite';
import {jobsMediaHandler} from '../supabase/functions/jobs-media/handler.mjs';
import {imageBytes} from './helpers/jobs-avatar-webp.mjs';
import {candidateMediaHandler} from '../supabase/functions/jobs-candidate-media/handler.mjs';
import {validDocx,validPdf} from '../supabase/functions/_shared/jobs-media-validation.mjs';

const candidate='70000000-0000-4000-8000-000000000001';
const other='70000000-0000-4000-8000-000000000002';
const recruiter='70000000-0000-4000-8000-000000000003';
const editor='70000000-0000-4000-8000-000000000004';
const owner='70000000-0000-4000-8000-000000000005';
const administrator='70000000-0000-4000-8000-000000000006';
const application='80000000-0000-4000-8000-000000000001';
function pdfFixture(label='fixture'){
  let text=`%PDF-1.7\n% ${label}\n`;
  const offsets=[0];
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>'];
  for(const [index,value] of objects.entries()){
    offsets.push(text.length);text+=`${index+1} 0 obj\n${value}\nendobj\n`;
  }
  const xref=text.length;
  return text+`xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map(offset=>`${String(offset).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}
const pdf=pdfFixture();
const migrations=(await readdir(new URL('../supabase/migrations/',import.meta.url))).filter(file=>file.endsWith('.sql')).sort();

function zipFixture(entries){
  const local=[],central=[];
  let offset=0;
  for(const [name,text] of Object.entries(entries)){
    const filename=Buffer.from(name),bytes=Buffer.from(text),compressed=deflateRawSync(bytes);
    const header=Buffer.alloc(30),directory=Buffer.alloc(46),checksum=crc32(bytes);
    header.writeUInt32LE(0x04034b50,0);header.writeUInt16LE(20,4);header.writeUInt16LE(8,8);
    header.writeUInt32LE(checksum,14);header.writeUInt32LE(compressed.length,18);header.writeUInt32LE(bytes.length,22);header.writeUInt16LE(filename.length,26);
    directory.writeUInt32LE(0x02014b50,0);directory.writeUInt16LE(20,4);directory.writeUInt16LE(20,6);directory.writeUInt16LE(8,10);
    directory.writeUInt32LE(checksum,16);directory.writeUInt32LE(compressed.length,20);directory.writeUInt32LE(bytes.length,24);directory.writeUInt16LE(filename.length,28);directory.writeUInt32LE(offset,42);
    local.push(header,filename,compressed);central.push(directory,filename);
    offset+=header.length+filename.length+compressed.length;
  }
  const dir=Buffer.concat(central),end=Buffer.alloc(22),count=Object.keys(entries).length;
  end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(count,8);end.writeUInt16LE(count,10);end.writeUInt32LE(dir.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,dir,end]);
}

test('private documents require a PDF trailer or actual OOXML package entries',async()=>{
  const packageEntries={
    '[Content_Types].xml':'<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels':'<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml':'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>'
  };
  const docx=zipFixture(packageEntries);
  assert.equal(await validDocx(docx),true);
  assert.equal(await validDocx(docx.subarray(0,-1)),false);
  assert.equal(await validDocx(zipFixture({'notes.txt':'A generic ZIP'})),false);
  assert.equal(await validDocx(zipFixture({...packageEntries,'word/document.xml':'not a document'})),false);
  assert.equal(validPdf(Buffer.from(pdf)),true);
  assert.equal(validPdf(Buffer.from('%PDF-1.7\nunfinished')),false);
});

async function jobsDatabase(files){
  const db=new PGlite();
  await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;create schema storage;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,deleted_at timestamptz,is_anonymous boolean default false,banned_until timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select '{}'::jsonb$$;
    grant usage on schema auth,storage to anon,authenticated;
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text,metadata jsonb,user_metadata jsonb);
    alter table storage.objects enable row level security;grant select,insert,update,delete on storage.objects to anon,authenticated;`);
  // Use the real migration chain, including the Jobs-only recruiter predicates.
  for(const file of files)await db.exec(await readFile(new URL('../supabase/migrations/'+file,import.meta.url),'utf8'));
  return db;
}

test('removing the Media Library stops while it holds anything and leaves the CV rules alone',async()=>{
  const removal=migrations.find(file=>file.endsWith('_jobs_media_library_removal.sql'));
  const db=await jobsDatabase(migrations.slice(0,migrations.indexOf(removal)));
  try{
    const sql=await readFile(new URL('../supabase/migrations/'+removal,import.meta.url),'utf8');
    const rules=async()=>(await db.query("select policyname,cmd,roles::text,qual,with_check from pg_policies where schemaname='storage' and policyname like 'jobs_storage_%' order by policyname")).rows;
    const library=async()=>(await db.query("select to_regclass('public.jobs_cms_media')::text as images,to_regclass('jobs_private.cms_r2_uploads')::text as uploads,to_regprocedure('public.jobs_media_cms_reference(uuid)')::text as reference,(select count(*)::int from pg_policies where policyname like 'jobs_media_%') as rules")).rows[0];
    const before=await rules(),present=await library();
    assert.equal(before.length,5);assert.equal(present.images,'jobs_cms_media');assert.equal(present.rules,4);
    await db.query("insert into storage.objects(bucket_id,name) values('jobs-media','left-behind.png')");
    await assert.rejects(()=>db.exec(sql),/The Media Library is not empty/);
    await db.exec('rollback');
    assert.deepEqual(await library(),present);
    await db.query("delete from storage.objects where bucket_id='jobs-media'");
    await db.exec(sql);
    assert.deepEqual(await library(),{images:null,uploads:null,reference:null,rules:0});
    assert.deepEqual(await rules(),before);
  }finally{await db.close();}
});

test('Jobs R2 media preserves private ownership, verified uploads, quarantine and explicit permanent deletion',async()=>{
  const db=await jobsDatabase(migrations),objects=new Map();
  try{
    for(const id of [candidate,other,recruiter,editor,owner,administrator])await db.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[id,id+'@example.test']);
    for(const id of [candidate,other])await db.query('insert into public.jobs_candidates(id,full_name,email) values($1,$2,$3)',[id,'Candidate',id+'@example.test']);
    await db.query("insert into jobs_private.staff_members(user_id,role) values($1,'recruiter'),($2,'editor')",[recruiter,editor]);
    await db.query("insert into jobs_private.staff_members(user_id,role,protected) values($1,'admin',true),($2,'admin',false)",[owner,administrator]);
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
      async stat(ref){const item=objects.get(key(ref));if(!item)throw missing();return {sizeBytes:item.bytes.length,contentType:item.type,etag:'fixture-etag'};},
      async upload(ref,bytes,{contentType}){objects.set(key(ref),{bytes:bytes.slice(),type:contentType});},
      async download(ref){const item=objects.get(key(ref));if(!item)throw missing();return new Blob([failVerify?new Uint8Array([0]):item.bytes]).stream();},
      async signDownload(ref){return 'https://example.test/'+key(ref);},
      async list(bucket){
        return {cursor:null,items:[...objects].filter(([name])=>name.startsWith(bucket+'/')).map(([name,item])=>({key:name.slice(bucket.length+1),sizeBytes:item.bytes.length,etag:'fixture-etag',modifiedAt:'2020-01-01T00:00:00Z'}))};
      },
      async remove(ref){
        if(failDelete)throw new Error('provider unavailable');
        objects.delete(key(ref));
        if(ref.provider==='supabase')await db.query('delete from storage.objects where bucket_id=$1 and name=$2',[ref.bucket,ref.key]);
      }
    };
    const handle=candidateMediaHandler({namespace:'staging-ref',storage,action:rpc,authenticate:async header=>header?.slice(7)||null});
    const post=(actor,body)=>handle(new Request('https://example.test/media',{method:'POST',headers:{authorization:'Bearer '+actor,'content-type':'application/json'},body:JSON.stringify(body)}));
    const upload=(actor,{kind='cv',id=candidate,app=application,type='application/pdf',body=pdf}={})=>handle(new Request('https://example.test/media',{method:'PUT',headers:{authorization:'Bearer '+actor,'content-type':type,'x-jobs-media-kind':kind,'x-jobs-candidate-id':id,'x-jobs-application-id':app,'x-jobs-file-name':'test.pdf'},body}));
    assert.equal((await upload(candidate)).status,503,'R2 requires explicit activation');
    await db.exec('update jobs_private.candidate_media_settings set enabled=true');
    assert.equal((await upload(other)).status,403);
    assert.equal((await upload(editor)).status,403);
    assert.equal((await upload(candidate,{body:'not a PDF'})).status,400);
    assert.equal((await upload(candidate,{body:'%PDF-1.7\ntruncated'})).status,400);
    assert.equal((await upload(candidate,{type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',body:new Uint8Array([80,75,3,4,0,0])})).status,400);
    const first=await upload(candidate);assert.equal(first.status,200,await first.clone().text());
    const cv=await first.json();assert.equal(cv.state,'ready');assert.equal(objects.size,1);
    const retry=await upload(candidate);assert.equal(retry.status,200);assert.equal((await retry.json()).id,cv.id);assert.equal(objects.size,1);
    assert.equal((await db.query("select storage_provider from public.jobs_application_documents where candidate_media_id=$1",[cv.id])).rows[0].storage_provider,'r2');
    assert.equal((await post(other,{action:'read',id:cv.id})).status,403);
    assert.equal((await post(recruiter,{action:'read',id:cv.id})).status,200);
    const document=await upload(recruiter,{kind:'document',app:'',body:pdfFixture('recruiter')});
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
    const truncatedPng=new Uint8Array([137,80,78,71,13,10,26,10,42]);
    assert.equal((await upload(candidate,{kind:'portrait',app:'',type:'image/png',body:truncatedPng})).status,400);
    const png=new Uint8Array(await readFile(new URL('../dist/assets/favicon-32.png',import.meta.url)));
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
    const pending=await upload(candidate,{kind:'document',app:'',body:pdfFixture('interrupted')});
    assert.equal(pending.status,503);
    const pendingRows=(await (await post(candidate,{action:'list',candidate_id:candidate})).json()).items.filter(row=>row.state==='pending');
    assert.equal(pendingRows.length,1);assert.equal(pendingRows[0].busy,true);
    assert.equal((await post(candidate,{action:'delete',id:pendingRows[0].id})).status,409);
    await db.query("update jobs_private.candidate_media set lease_until=now()-interval '1 minute' where id=$1",[pendingRows[0].id]);
    failVerify=false;
    const recovered=await upload(candidate,{kind:'document',app:'',body:pdfFixture('interrupted')});
    assert.equal(recovered.status,200);assert.equal((await recovered.json()).id,pendingRows[0].id);
    // Jobs recruiters cannot bypass the existing staff-account visibility rule.
    await db.query("insert into public.jobs_candidates(id,full_name,email) values($1,'Staff candidate',$2)",[editor,editor+'@example.test']);
    assert.equal((await post(recruiter,{action:'list',candidate_id:editor})).status,403);
    await db.query("update jobs_private.staff_members set active=false where user_id=$1",[recruiter]);
    assert.equal((await post(recruiter,{action:'list',candidate_id:candidate})).status,403);
    // Site-wide management uses the real migrations and the mock R2 provider.
    const serviceRpc=async(name,args)=>{
      assert.match(name,/^[a-z_]+$/);
      await db.exec('set role service_role');
      try{
        const result=await db.query('select public.'+name+'('+Object.keys(args).map((key,i)=>`${key}=>$${i+1}`).join(',')+') result',Object.values(args));
        return name==='jobs_media_cleanup_claim'?result.rows.map(row=>row.result):result.rows[0]?.result;
      }finally{await db.exec('reset role');}
    };
    const unified=jobsMediaHandler({namespace:'staging-ref',storage,authenticate:async header=>header?.slice(7)||null,
      role:actor=>serviceRpc('jobs_media_admin_role',{p_actor:actor}),rpc:serviceRpc,cleanupKey:'fixture-only'});
    const manage=(actor,data)=>unified(new Request('https://example.test/jobs-media',{method:'POST',headers:{authorization:'Bearer '+actor,'content-type':'application/json'},body:JSON.stringify(data)}));
    const avatarUpload=(actor,expected='none')=>unified(new Request('https://example.test/jobs-media',{method:'PUT',headers:{authorization:'Bearer '+actor,'content-type':'image/webp',
      'x-jobs-media-action':'avatar','x-jobs-avatar-owner':actor,'x-jobs-avatar-version':expected},body:imageBytes}));
    await db.exec('update jobs_private.media_r2_settings set avatar_enabled=true');
    // The Media Library's upload, public image, delete and scan routes no longer exist.
    const libraryUpload=await unified(new Request('https://example.test/jobs-media',{method:'PUT',headers:{authorization:'Bearer '+owner,'content-type':'image/png','x-jobs-media-action':'cms'},body:png}));
    assert.equal(libraryUpload.status,400);
    assert.equal((await unified(new Request('https://example.test/jobs-media?image='+candidate))).status,401);
    assert.equal((await manage(owner,{action:'cms_delete',id:candidate,bucket:'garyjobs-r2-jobs-media',confirm:true})).status,400);
    assert.equal((await manage(owner,{action:'scan',bucket:'garyjobs-r2-jobs-media'})).status,400);
    // Retire the previous Supabase photo, keep it on provider failure, and
    // let the existing cleanup schedule retry without touching active photos.
    const legacyId='91000000-0000-4000-8000-000000000001';
    const otherLegacyId='91000000-0000-4000-8000-000000000002';
    const legacyBucket='gary-jobs-profile-photos';
    for(const [actor,id] of [[candidate,legacyId],[other,otherLegacyId]]){
      const path=`${actor}/${id}.webp`;
      await db.query("insert into jobs_private.jobs_avatar_uploads(id,user_id,state) values($1,$2,'active')",[id,actor]);
      await db.query('insert into public.jobs_avatar_profiles(user_id,version,path) values($1,$2,$3)',[actor,id,path]);
      await db.query('insert into storage.objects(bucket_id,name,user_metadata) values($1,$2,$3)',[legacyBucket,path,{profileAvatar:{app:'jobs',owner:actor,id}}]);
      objects.set(legacyBucket+'/'+path,{bytes:imageBytes,type:'image/webp'});
    }
    failDelete=true;
    const accountImage=await avatarUpload(candidate,legacyId);assert.equal(accountImage.status,200,await accountImage.clone().text());
    const legacyKey=`${legacyBucket}/${candidate}/${legacyId}.webp`;
    const activeLegacyKey=`${legacyBucket}/${other}/${otherLegacyId}.webp`;
    assert.ok(objects.has(legacyKey));
    assert.equal((await db.query('select state from jobs_private.jobs_avatar_uploads where id=$1',[legacyId])).rows[0].state,'deleting');
    failDelete=false;
    await db.query("update jobs_private.jobs_avatar_uploads set retry_at=now()-interval '1 minute' where id=$1",[legacyId]);
    assert.equal((await manage(owner,{action:'cleanup',confirm:true})).status,200);
    assert.equal(objects.has(legacyKey),false);
    assert.ok(objects.has(activeLegacyKey));
    assert.equal((await db.query('select count(*)::int n from jobs_private.jobs_avatar_uploads where id=$1',[legacyId])).rows[0].n,0);
    const avatar=await accountImage.json();
    assert.equal((await manage(other,{action:'avatar_read',path:avatar.path})).status,403);
    const avatarBytes=await manage(candidate,{action:'avatar_read',path:avatar.path});
    assert.equal(avatarBytes.status,200);assert.deepEqual(Buffer.from(await avatarBytes.arrayBuffer()),imageBytes);
    const replacement=await avatarUpload(candidate,avatar.version);assert.equal(replacement.status,200,await replacement.clone().text());
    const secondAvatar=await replacement.json();
    const replaced=(await db.query("select mode,phase from jobs_private.media_cleanup_queue where source_id=$1",[avatar.version])).rows[0];
    assert.deepEqual(replaced,{mode:'quarantine',phase:'done'});
    const removed=await manage(candidate,{action:'avatar_remove',owner:candidate,expected:secondAvatar.version});
    assert.equal(removed.status,200,await removed.clone().text());
    const permanent=(await db.query("select mode,phase from jobs_private.media_cleanup_queue where source_id=$1",[secondAvatar.version])).rows[0];
    assert.deepEqual(permanent,{mode:'permanent',phase:'done'});
    // Only a protected Owner can read the report, through the function and in the database.
    assert.equal((await manage(administrator,{action:'catalogue',view:'inventory'})).status,403);
    await assert.rejects(()=>serviceRpc('jobs_media_catalogue',{p_actor:administrator,p_namespace:'staging-ref',p_bucket:'',p_view:'inventory',p_query:'',p_offset:0}),/jobs\.forbidden/);
    const catalogue=await manage(owner,{action:'catalogue',view:'inventory'});
    assert.equal(catalogue.status,200,await catalogue.clone().text());
    const report=await catalogue.json();assert.equal(report.canCleanup,true);
    assert.deepEqual(report.buckets.map(row=>row.provider+' '+row.bucket).sort(),['r2 garyjobs-r2-candidate-cvs','r2 garyjobs-r2-deletion','r2 garyjobs-r2-profile-photos','r2 garyjobs-r2-vacancy-images',
      'supabase gary-jobs-profile-photos','supabase jobs-cv','supabase jobs-vacancy-images']);
    assert.deepEqual(Object.keys(report.config).sort(),['avatar','candidate','vacancy']);
    assert.equal(report.config.avatar,true);
    assert.equal((await manage(candidate,{action:'catalogue'})).status,403);
    assert.equal((await manage(administrator,{action:'cleanup',confirm:true})).status,403);
    // An abandoned reservation is moved only after destination verification.
    failVerify=true;
    await upload(other,{kind:'document',id:other,app:'',body:pdfFixture('abandoned')});
    failVerify=false;
    const abandoned=(await db.query("select * from jobs_private.candidate_media where candidate_id=$1 and state='pending'",[other])).rows[0];
    await db.query("update jobs_private.candidate_media set created_at=now()-interval '2 days',lease_until=now()-interval '1 minute' where id=$1",[abandoned.id]);
    failDelete=true;
    const cleanup=await manage(owner,{action:'cleanup',confirm:true});
    assert.equal(cleanup.status,200,await cleanup.clone().text());
    assert.ok((await cleanup.json()).pending>0);
    const queued=(await db.query("select * from jobs_private.media_cleanup_queue where source_id=$1",[abandoned.id])).rows[0];
    assert.equal(queued.phase,'copied');
    assert.ok(objects.has(abandoned.bucket+'/'+abandoned.object_path));
    assert.ok(objects.has('garyjobs-r2-deletion/'+queued.deletion_key));
    failDelete=false;
    await db.query("update jobs_private.media_cleanup_queue set lease_until=now()-interval '1 minute' where id=$1",[queued.id]);
    assert.equal((await manage(owner,{action:'cleanup',confirm:true})).status,200);
    assert.equal(objects.has(abandoned.bucket+'/'+abandoned.object_path),false);
    const done=(await db.query("select phase,mode from jobs_private.media_cleanup_queue where id=$1",[queued.id])).rows[0];
    assert.deepEqual(done,{phase:'done',mode:'quarantine'});
    await db.query("update jobs_private.media_cleanup_queue set expires_at=now()-interval '1 minute' where id=$1",[queued.id]);
    assert.equal((await manage(owner,{action:'cleanup',confirm:true})).status,200);
    assert.equal(objects.has('garyjobs-r2-deletion/'+queued.deletion_key),false);
    // Shared physical buckets may contain another project's objects.
    const photos='garyjobs-r2-profile-photos';
    const ownOrphan=photos+'/jobs/staging-ref/avatars/orphan',foreignOrphan=photos+'/jobs/production-ref/avatars/orphan';
    objects.set(ownOrphan,{bytes:png,type:'image/png'});objects.set(foreignOrphan,{bytes:png,type:'image/png'});
    assert.equal((await manage(administrator,{action:'scan',bucket:photos})).status,403);
    const scan=await manage(owner,{action:'scan',bucket:photos});
    assert.equal(scan.status,200,await scan.clone().text());assert.equal((await scan.json()).failed,undefined);
    const review=await manage(owner,{action:'catalogue',view:'review',bucket:photos});
    const reviewRows=(await review.json()).items.filter(row=>row.status==='unregistered');
    assert.deepEqual(reviewRows.map(row=>row.object_key),['jobs/staging-ref/avatars/orphan']);
    assert.equal((await manage(administrator,{action:'quarantine_unregistered',bucket:photos,id:reviewRows[0].id,confirm:true})).status,403);
    const moved=await manage(owner,{action:'quarantine_unregistered',bucket:photos,id:reviewRows[0].id,confirm:true});
    assert.equal(moved.status,200,await moved.clone().text());assert.equal((await moved.json()).processed,1);
    assert.equal(objects.has(ownOrphan),false);assert.equal(objects.has(foreignOrphan),true);
    await db.exec('set role authenticated');
    await assert.rejects(()=>db.query('select public.jobs_candidate_media_action($1,$2,$3)',[candidate,'list',{candidate_id:candidate}]),/permission denied/);
  }finally{await db.close();}
});

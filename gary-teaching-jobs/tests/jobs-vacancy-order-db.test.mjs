import test from 'node:test';
import assert from 'node:assert/strict';
import {setup, ids, list, saveOrder, keys} from './helpers/jobs-vacancy-order-db.mjs';

const orderChanged = error => error.code === 'PT409' && error.message === 'jobs.vacancy_order_changed';
const forbidden = error => error.code === '42501';

test('vacancy order backfills the homepage sequence and follows publication, expiry, archive and withdrawal', async () => {
  const h = await setup(true);
  try {
    const [first,second] = h.before;
    assert.deepEqual((await h.publicCards()).map(row => row.id), [second.id,first.id]);
    const added = await h.publish('Published after upgrade', 'universities');
    assert.deepEqual((await h.publicCards()).map(row => row.id), [second.id,first.id,added.id]);
    const draft = await h.as('editor', tx => h.write(tx,h.draft('Private draft')));
    const updated = await h.as('editor', tx => h.write(tx,{...first,title_en:'Unpublished first revision'}));
    assert.equal(updated.status,'draft');
    assert.deepEqual((await h.as('recruiter', list)).items.map(row => row.title_en),
      [second.title_en,first.title_en,added.title_en]);
    const republished = await h.as('publisher', tx => h.transition(tx,updated,'published'));
    assert.deepEqual((await h.publicCards()).map(row => row.id), [second.id,first.id,added.id]);

    const stale = await h.as('editor', list);
    await h.db.query('update public.jobs_public_content set expires_on=current_date-1 where id=$1',[second.id]);
    await assert.rejects(h.as('editor', tx => saveOrder(tx,stale.version,keys(stale))),orderChanged);
    const renewed = await h.as('publisher', async tx => {
      const revision = await h.write(tx,second);
      return h.transition(tx,revision,'published');
    });
    assert.deepEqual((await h.publicCards()).map(row => row.id), [first.id,added.id,renewed.id]);
    await h.as('publisher', tx => tx.query('select public.jobs_cms_withdraw($1,$2)',[republished.id,republished.version]));
    await h.as('publisher', tx => h.transition(tx,added,'archived'));
    const last = await h.as('recruiter', list);
    assert.deepEqual(keys(last),[renewed.id]);
    await assert.rejects(h.as('recruiter', tx => saveOrder(tx,last.version,[draft.id])),orderChanged);
    assert.deepEqual((await h.publicCards()).map(row => row.id),[renewed.id]);
  } finally { await h.db.close(); }
});

test('all active Jobs roles can save order only, with a version, audit identity and no publication writes', async () => {
  const h = await setup();
  try {
    assert.deepEqual(keys(await h.as('recruiter', list)),[]);
    const first = await h.publish('First vacancy');
    const second = await h.publish('Second vacancy');
    const third = await h.publish('Third vacancy');
    const capturePublication = async () => (await h.db.query(`select
      (select jsonb_agg(to_jsonb(e) order by id) from public.jobs_cms_entries e) as entries,
      (select jsonb_agg(to_jsonb(p) order by id) from public.jobs_public_content p) as publication,
      (select jsonb_agg(to_jsonb(r) order by id) from public.jobs_cms_revisions r) as revisions`)).rows[0];
    const unchanged = await capturePublication();
    for (const name of ['editor','publisher','recruiter','admin','owner']) {
      const {version,items} = await h.as(name,list);
      const requested = items.map(item=>item.id).reverse();
      const next = await h.as(name,tx=>saveOrder(tx,version,requested));
      assert.deepEqual(keys(await h.as(name,list)),requested);
      assert.deepEqual((await h.publicCards()).map(row=>row.id),requested);
      assert.equal(await h.as(name,tx=>saveOrder(tx,next,requested)),next,'no-op saves leave the version and audit unchanged');
    }
    const initial = await h.as('recruiter',list);
    for (const name of [null,'candidate','suspended','unverified','banned','anonymous']) {
      await assert.rejects(h.as(name,list),forbidden);
      await assert.rejects(h.as(name,tx=>saveOrder(tx,initial.version,[first.id,second.id,third.id])),forbidden);
    }
    await assert.rejects(h.as('editor', list, {is_anonymous:true}),forbidden);
    await assert.rejects(h.as('candidate',list,{app_metadata:{role:'admin',home_role:'owner'}}),forbidden);
    await assert.rejects(h.as('recruiter',tx=>h.write(tx,h.draft('Forbidden edit'))),forbidden);
    await assert.rejects(h.as('editor',tx=>h.transition(tx,first,'archived')),forbidden);
    await assert.rejects(h.as('admin',tx=>tx.query('select * from jobs_private.vacancy_display_order_audit')),forbidden);
    await assert.rejects(h.as('recruiter',tx=>tx.query('update jobs_private.vacancy_display_order set version=100')),forbidden);
    await assert.rejects(h.as('publisher',tx=>saveOrder(tx,initial.version,[first.id,first.id,third.id])),orderChanged);

    const proposed = [keys(initial).reverse(), [second.id,first.id,third.id]];
    const attempted = await Promise.allSettled([
      h.as('editor',tx=>saveOrder(tx,initial.version,proposed[0])),
      h.as('recruiter',tx=>saveOrder(tx,initial.version,proposed[1])),
    ]);
    const accepted = attempted.findIndex(result=>result.status==='fulfilled');
    assert.ok(accepted>=0);
    assert.equal(attempted[1-accepted].status,'rejected');
    assert.ok(orderChanged(attempted[1-accepted].reason));
    assert.deepEqual(keys(await h.as('publisher',list)),proposed[accepted]);
    assert.deepEqual(await capturePublication(),unchanged);
    const audit = (await h.db.query('select actor_user_id,changed_at,previous_ids,vacancy_ids from jobs_private.vacancy_display_order_audit order by version')).rows;
    assert.deepEqual(audit.map(row=>row.actor_user_id),['editor','publisher','recruiter','admin','owner',accepted===0?'editor':'recruiter'].map(name=>ids[name]));
    assert.ok(audit.every(row=>row.changed_at instanceof Date && row.changed_at.getTime()>0));
    assert.deepEqual(audit.at(-1).previous_ids,keys(initial));
    assert.deepEqual(audit.at(-1).vacancy_ids,proposed[accepted]);
  } finally { await h.db.close(); }
});

test('permanent vacancy deletion is restricted to administrators and preserves recruitment while queuing both storage providers',async()=>{
 const h=await setup();
 try{
  const vacancy=await h.publish('Delete my vacancy');
  await h.db.query('insert into public.jobs_candidates(id,full_name,email) values($1,$2,$3)',[ids.candidate,'Test Candidate','candidate@example.test']);
  const application=(await h.db.query("insert into public.jobs_applications(candidate_id,vacancy_id,vacancy_title,client_request_id) values($1,$2,$3,gen_random_uuid()) returning id",[ids.candidate,vacancy.id,vacancy.title_en])).rows[0];
  await h.db.query("insert into public.jobs_application_events(application_id,stage) values($1,'submitted')",[application.id]);
  const images=(await h.db.query(`insert into jobs_private.vacancy_images(vacancy_id,uploaded_by,mime_type,size_bytes,width,height,state,storage_provider,storage_bucket)
   values($1,$2,'image/jpeg',100,10,10,'ready','supabase','jobs-vacancy-images'),
         ($1,$2,'image/jpeg',100,10,10,'ready','r2','garyjobs-r2-vacancy-images'),
         ($1,$2,'image/jpeg',100,10,10,'pending','r2','garyjobs-r2-vacancy-images') returning id,storage_provider,state`,[vacancy.id,ids.admin])).rows;
  const uploading=images.find(row=>row.state==='pending');
  await h.db.query("update jobs_private.vacancy_images set upload_until=now()+interval '10 minutes' where id=$1",[uploading.id]);
  const remove=(actor,version=vacancy.version)=>h.as(actor,async tx=>(await tx.query('select public.jobs_cms_delete_vacancy($1,$2) result',[vacancy.id,version])).rows[0].result);
  await assert.rejects(()=>remove('publisher'),forbidden);
  await assert.rejects(()=>remove('admin',vacancy.version-1),error=>error.code==='PT409');
  assert.equal((await remove('admin')).deleted,true);
  assert.equal((await remove('owner')).deleted,true,'retry is idempotent');
  assert.equal((await h.publicCards()).length,0);
  const retained=(await h.db.query('select vacancy_id,deleted_vacancy_id,vacancy_title from public.jobs_applications where id=$1',[application.id])).rows[0];
  assert.deepEqual(retained,{vacancy_id:null,deleted_vacancy_id:vacancy.id,vacancy_title:vacancy.title_en});
  assert.equal((await h.db.query('select count(*)::int n from public.jobs_application_events where application_id=$1',[application.id])).rows[0].n,1);
  assert.equal((await h.db.query('select jsonb_array_length(revisions) n from jobs_private.deleted_vacancies where id=$1',[vacancy.id])).rows[0].n,2);
  const claim=actor=>h.as(actor,async tx=>(await tx.query('select item from public.jobs_vacancy_image_claim_detached($1,$2::uuid[]) item',[vacancy.id,[]])).rows.map(row=>row.item));
  await assert.rejects(()=>claim('editor'),forbidden);
  const claims=await claim('admin');
  assert.equal(claims.length,2);
  assert.deepEqual(new Set(claims.map(row=>row.provider)),new Set(['r2','supabase']));
  assert.ok(claims.every(row=>row.delete_kind==='forget'));
  for(const row of claims){
   assert.equal((await h.db.query('select public.jobs_vacancy_image_cleanup_finish_managed($1,$2,$3,$4,$5) done',[row.id,row.claim_token,row.provider,row.bucket,row.key])).rows[0].done,true);
  }
  assert.equal((await h.db.query('select count(*)::int n from jobs_private.vacancy_image_removals where vacancy_id=$1',[vacancy.id])).rows[0].n,2);
  await h.db.query('update jobs_private.vacancy_images set upload_until=now() where id=$1',[uploading.id]);
  assert.equal((await claim('owner'))[0].id,uploading.id);
 }finally{await h.db.close();}
});


test('Jobs intake emails are claimed once by the worker for recruiters and administrators',async()=>{
 const h=await setup();
 try{
  const vacancy=await h.publish('Intake email fixture');
  await h.db.query("insert into public.jobs_candidates(id,full_name,email) values($1,'Fixture Candidate','candidate@example.test')",[ids.candidate]);
  const application=(await h.db.query("insert into public.jobs_applications(candidate_id,vacancy_id,vacancy_title,client_request_id) values($1,$2,$3,gen_random_uuid()) returning id",[ids.candidate,vacancy.id,vacancy.title_en])).rows[0];
  await assert.rejects(()=>h.as('recruiter',tx=>tx.query('select * from public.jobs_claim_intake_emails()')),forbidden);
  await h.db.exec('set role service_role');
  const rows=(await h.db.query('select * from public.jobs_claim_intake_emails()')).rows;
  assert.ok(rows.every(row=>row.kind==='application'&&row.record_id===application.id));
  assert.deepEqual(rows.map(row=>row.recipient).sort(),['admin@example.test','owner@example.test','recruiter@example.test']);
  assert.equal((await h.db.query('select * from public.jobs_claim_intake_emails()')).rows.length,0);
 }finally{await h.db.close();}
});

test('Jobs intake emails retry after a failure and stop once sent, withdrawn or no longer allowed',async()=>{
 const h=await setup();
 const worker=async(sql,params)=>{
  await h.db.exec('set role service_role');
  try{return (await h.db.query(sql,params)).rows;}finally{await h.db.exec('reset role');}
 };
 const claim=()=>worker('select * from public.jobs_claim_intake_emails()');
 const finish=async(row,sent)=>(await worker('select public.jobs_finish_intake_email($1,$2,$3) as done',[row.id,row.lease,sent]))[0].done;
 const makeDue=()=>h.db.exec("update jobs_private.jobs_intake_email_outbox set due_at=now()-interval '1 second'");
 const minutesLeft=async row=>(await h.db.query('select round(extract(epoch from due_at-now())/60)::int as minutes from jobs_private.jobs_intake_email_outbox where id=$1',[row.id])).rows[0].minutes;
 const names=rows=>rows.map(row=>row.recipient.split('@')[0]).sort();
 const submit=request=>h.as('candidate',async tx=>(await tx.query('select * from public.jobs_submit_application(null,$1,$2,$3)',
  [{full_name:'Fixture Candidate',consent:true},'I would like to apply.',request])).rows[0]);
 try{
  const request='52000000-0000-4000-8000-000000000001',application=await submit(request);
  const first=await claim(),row=name=>first.find(item=>item.recipient===name+'@example.test');
  assert.deepEqual(names(first),['admin','owner','recruiter']);
  await submit(request);
  assert.equal((await claim()).length,0,'a repeated request must not queue another email');

  assert.equal(await finish({...row('admin'),lease:row('owner').lease},true),false,'only the holder of the lease may settle an email');
  assert.equal(await finish(row('admin'),true),true);
  assert.equal(await finish(row('owner'),false),true);
  assert.equal(await minutesLeft(row('owner')),5);
  assert.equal((await claim()).length,0,'a failed email waits before its next attempt');

  // The recruiter's email was claimed but never settled, as if the sender had stopped halfway.
  await makeDue();
  const second=await claim();
  assert.deepEqual(names(second),['owner','recruiter']);
  assert.equal(await finish(second.find(item=>item.recipient==='owner@example.test'),false),true);
  assert.equal(await minutesLeft(row('owner')),10,'each failure doubles the wait');
  assert.equal(await finish(row('recruiter'),true),false,'an expired lease must not settle a newer attempt');

  // Access is checked again just before sending, and a skipped email does not come back.
  await h.db.query('update jobs_private.staff_members set active=false where user_id=$1',[ids.recruiter]);
  await makeDue();
  assert.deepEqual(names(await claim()),['owner']);
  await h.db.query('update jobs_private.staff_members set active=true where user_id=$1',[ids.recruiter]);
  await h.as('admin',tx=>tx.query("select * from public.jobs_transition_application($1,'withdrawn',null,$2)",[application.id,application.version]));
  await makeDue();
  assert.equal((await claim()).length,0,'a withdrawn application needs no email');
  assert.deepEqual((await h.db.query(`select u.email,o.attempts,o.sent_at is not null as sent,o.skipped_at is not null as skipped
   from jobs_private.jobs_intake_email_outbox o join auth.users u on u.id=o.recipient_id order by u.email`)).rows,[
   {email:'admin@example.test',attempts:1,sent:true,skipped:false},
   {email:'owner@example.test',attempts:3,sent:false,skipped:true},
   {email:'recruiter@example.test',attempts:2,sent:false,skipped:true},
  ]);

  await submit('52000000-0000-4000-8000-000000000002');
  await h.db.exec('update jobs_private.jobs_intake_email_outbox set attempts=8 where sent_at is null and skipped_at is null');
  assert.equal((await claim()).length,0,'an address that keeps failing is given up after eight attempts');

  const calls=['select * from public.jobs_claim_intake_emails()','select public.jobs_finish_intake_email(gen_random_uuid(),gen_random_uuid(),true)'];
  const table='select * from jobs_private.jobs_intake_email_outbox';
  for(const name of [null,'candidate','recruiter','admin'])for(const sql of [...calls,table])
   await assert.rejects(()=>h.as(name,tx=>tx.query(sql)),forbidden,`${name??'a visitor'} must not run: ${sql}`);
  await assert.rejects(()=>worker(table),forbidden,'the sender may only use its two functions');
 }finally{await h.db.close();}
});

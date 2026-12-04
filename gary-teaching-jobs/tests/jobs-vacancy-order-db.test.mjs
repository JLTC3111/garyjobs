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

import {readFile, readdir} from 'node:fs/promises';
import {PGlite} from '@electric-sql/pglite';

const migrations = new URL('../../supabase/migrations/', import.meta.url);
const ordered = '20261203191522_jobs_vacancy_display_order.sql';
const sql = name => readFile(new URL(name, migrations), 'utf8');
const profiles = ['admin', 'owner', 'editor', 'publisher', 'recruiter', 'candidate', 'suspended', 'unverified', 'banned', 'anonymous'];
export const ids = Object.fromEntries(profiles.map((name, index) => [name, `51000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`]));
export const list = async tx => (await tx.query('select public.jobs_get_vacancy_display_order() as snapshot')).rows[0].snapshot;
export const saveOrder = async (tx, version, ids) =>
  (await tx.query('select public.jobs_save_vacancy_display_order($1,$2) as version', [version, ids])).rows[0].version;
export const keys = snapshot => snapshot.items.map(item => item.id);

export async function setup(backfill = false) {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create schema auth; create schema storage;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
        deleted_at timestamptz,is_anonymous boolean default false,banned_until timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb,'{}'::jsonb)$$;
      grant usage on schema auth,storage to anon,authenticated;
      create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
      create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text,user_metadata jsonb);
      alter table storage.objects enable row level security;`);
    for (const name of profiles) {
      await db.query(`insert into auth.users(id,email,email_confirmed_at,is_anonymous,banned_until)
        values($1,$2,case when $3 then null else now() end,$4,case when $5 then now()+interval '1 day' end)`,
      [ids[name], name+'@example.test', name === 'unverified', name === 'anonymous', name === 'banned']);
    }
    const names = (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort();
    for (const name of names.filter(name => name !== ordered)) await db.exec(await sql(name));
    for (const [name, role] of [
      ['admin','admin'], ['owner','admin'], ['editor','editor'], ['publisher','publisher'], ['recruiter','recruiter'],
      ['suspended','editor'], ['unverified','editor'], ['banned','editor'], ['anonymous','editor'],
    ]) await db.query('insert into jobs_private.staff_members(user_id,role,active,protected) values($1,$2,$3,$4)',
      [ids[name],role,name!=='suspended',name==='owner']);

    const as = (name, fn, claims = {}) => db.transaction(async tx => {
      await tx.exec(name ? 'set local role authenticated' : 'set local role anon');
      await tx.query("select set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claims',$2,true)",
        [ids[name] || '', JSON.stringify(claims)]);
      return fn(tx);
    });
    const draft = (title, category = 'public') => ({
      kind:'vacancy', slug:title.toLowerCase().replaceAll(' ','-'), title_en:title, body_en:'Teach and support learners in English.',
      data:{employer_name_en:'Example School',category_slug:category,location_slug:'hanoi',
        contact_email:'jobs@example.test',closes_on:'2099-12-31',hours:60},
    });
    const write = async (tx, record) => (await tx.query('select * from public.jobs_cms_save($1,$2)', [record, record.version ?? null])).rows[0];
    const transition = async (tx, row, status) => (await tx.query('select * from public.jobs_cms_transition($1,$2,$3)', [row.id,status,row.version])).rows[0];
    const publish = (title, category) => as('admin', async tx => transition(tx, await write(tx,draft(title,category)), 'published'));
    const before = backfill ? [await publish('Published first'), await publish('Published second')] : [];
    await db.exec(await sql(ordered));
    const publicCards = () => as(null, async tx => (await tx.query(`select id,title_en,vacancy_position
      from public.jobs_public_catalogue where kind='vacancy' order by vacancy_position nulls last,published_at desc,id`)).rows);
    return {db, as, draft, write, transition, publish, before, publicCards};
  } catch (error) {
    await db.close();
    throw error;
  }
}


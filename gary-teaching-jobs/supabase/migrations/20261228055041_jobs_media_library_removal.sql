-- Remove the Media Library. Every section has its own upload, so its table,
-- upload code and access rules are no longer used. Its buckets are deleted
-- separately, because Supabase does not allow that in SQL: see "Removing the
-- Media Library from another database" in docs/jobs-cms-and-recruitment.md.
--
-- The jobs_storage_*_guard rules on storage.objects still name the old bucket.
-- They also protect CVs, so they stay as they are.
begin;

-- Fail quickly instead of making other uploads wait behind these locks.
set local lock_timeout='5s';
lock table public.jobs_cms_media,jobs_private.cms_r2_uploads in access exclusive mode;

do $$
begin
 if exists(select 1 from public.jobs_cms_media)
  or exists(select 1 from jobs_private.cms_r2_uploads)
  or exists(select 1 from storage.objects where bucket_id='jobs-media')
  or exists(select 1 from jobs_private.media_cleanup_queue where source_kind='cms' or source_bucket='garyjobs-r2-jobs-media')
  or exists(select 1 from jobs_private.vacancy_r2_inventory where bucket='garyjobs-r2-jobs-media' and missing_at is null)
 then raise exception 'The Media Library is not empty, so nothing was removed.'; end if;
end;
$$;

create or replace view jobs_private.media_registry as
 select i.id::text as id,i.storage_provider as provider,i.storage_bucket as bucket,i.id::text as object_key,
  'vacancy'::text as kind,i.size_bytes::bigint as size_bytes,i.created_at,
  coalesce(i.storage_ready_at,i.created_at) as verified_at,
  case when i.state='discarding' then 'deleting' when i.state='pending' then 'pending'
    when i.vacancy_id is null then 'abandoned'
    when exists(select 1 from public.jobs_public_content p where p.id=i.vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id)) then 'published'
    when exists(select 1 from public.jobs_cms_entries e where e.id=i.vacancy_id and jobs_private.vacancy_gallery_has(e.data,i.id)) then 'draft'
    else 'recoverable' end as status,i.storage_etag as etag
 from jobs_private.vacancy_images i
 union all select m.id::text,'r2',m.bucket,m.object_path,m.kind,m.size_bytes,m.created_at,coalesce(m.ready_at,m.created_at),
   case when m.state='ready' then 'active' else m.state end,null from jobs_private.candidate_media m
 union all select d.id::text,'supabase','jobs-cv',d.object_path,'cv',d.size_bytes,d.created_at,d.created_at,'active',null
   from public.jobs_application_documents d where d.storage_provider='supabase'
 union all select u.id::text,u.storage_provider,case when u.storage_provider='r2' then 'garyjobs-r2-profile-photos' else 'gary-jobs-profile-photos' end,
   coalesce(u.storage_key,u.path),'avatar',u.size_bytes,u.created_at,u.created_at,u.state,null from jobs_private.jobs_avatar_uploads u where not u.removing;

create or replace function public.jobs_media_r2_config() returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('avatar',s.avatar_enabled and jobs_private.staff_identity_eligible(auth.uid()))
 from jobs_private.media_r2_settings s where singleton
$$;

-- Account photos only. The Edge Function authenticates the actor independently.
create or replace function public.jobs_media_upload_action(p_actor uuid,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 settings jobs_private.media_r2_settings; av jobs_private.jobs_avatar_uploads;
 old public.jobs_avatar_profiles; media_id uuid; expected uuid; ns text; key text;
begin
 if not jobs_private.staff_identity_eligible(p_actor) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 select * into strict settings from jobs_private.media_r2_settings where singleton;
 ns:=p_data->>'namespace';
 if p_action='avatar_reserve' and coalesce(ns,'') !~ '^[a-z0-9-]{1,80}$' then raise exception 'jobs.media_invalid' using errcode='23514'; end if;
 if p_data ? 'owner' and (p_data->>'owner')::uuid is distinct from p_actor then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 perform pg_advisory_xact_lock(hashtextextended('jobs:profile-avatar:'||p_actor::text,0));
 select * into old from public.jobs_avatar_profiles p where p.user_id=p_actor;
 if p_action='avatar_read' then
  if old.storage_provider<>'r2' or old.path is distinct from p_data->>'path' then raise exception 'jobs.forbidden' using errcode='42501'; end if;
  select * into strict av from jobs_private.jobs_avatar_uploads u where u.path=old.path and u.user_id=p_actor and u.state='active';
  return to_jsonb(av);
 end if;
 expected:=nullif(p_data->>'expected','none')::uuid;
 if old.version is distinct from expected then raise exception 'jobs.avatar_conflict' using errcode='PT409'; end if;
 if p_action='avatar_reserve' then
  if not settings.avatar_enabled then raise exception 'jobs.media_disabled' using errcode='55000'; end if;
  media_id:=gen_random_uuid();
  insert into jobs_private.jobs_avatar_uploads(id,user_id,storage_provider,storage_key,size_bytes,fingerprint,retry_at)
  values(media_id,p_actor,'r2','jobs/'||ns||'/avatars/'||p_actor::text||'/'||media_id::text||'.webp',
    (p_data->>'size_bytes')::integer,p_data->>'fingerprint',now()+interval '15 minutes') returning * into av;
  return to_jsonb(av);
 elsif p_action='avatar_ready' then
  select * into av from jobs_private.jobs_avatar_uploads u where u.id=(p_data->>'id')::uuid and u.user_id=p_actor and u.storage_provider='r2' and u.state='pending' and u.retry_at>now() for update;
  if not found then raise exception 'jobs.media_busy' using errcode='55000'; end if;
  media_id:=av.id;key:=av.path;
  update jobs_private.jobs_avatar_uploads set state='active',retry_at='infinity' where id=av.id;
 elsif p_action='avatar_remove' then
  media_id:=gen_random_uuid();key:=null;
 else raise exception 'jobs.media_invalid' using errcode='23514';
 end if;
 insert into public.jobs_avatar_profiles(user_id,version,path) values(p_actor,media_id,key)
  on conflict(user_id) do update set version=excluded.version,path=excluded.path;
 update jobs_private.jobs_avatar_uploads set state='retired',retry_at=now(),
  retirement_mode=case when p_action='avatar_remove' then 'permanent' else 'quarantine' end
  where id=old.version and state='active' and user_id=p_actor;
 return jsonb_build_object('ok',true,'version',media_id,'path',key);
end;
$$;

create or replace function public.jobs_media_cleanup_claim(p_namespace text,p_owner uuid default null) returns setof jsonb
language plpgsql security definer set search_path='' as $$
begin
 if p_namespace !~ '^[a-z0-9-]{1,80}$' then raise exception 'jobs.media_invalid' using errcode='23514'; end if;
 -- Owner-only global cleanup, or self-only immediate avatar cleanup.
 if p_owner is not null and not jobs_private.staff_identity_eligible(p_owner) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 if p_owner is null then
  with due as (
   select m.id from jobs_private.candidate_media m where
    (m.state='pending' and m.created_at<now()-interval '1 day' and m.lease_until<=now() or m.state='deleting' and m.lease_until<=now())
    and m.object_path like 'jobs/'||p_namespace||'/candidates/%'
    and not exists(select 1 from jobs_private.media_cleanup_queue q where q.source_kind='candidate' and q.source_id=m.id)
   order by m.created_at limit 4 for update skip locked
  ), claimed as (
   update jobs_private.candidate_media m set state=case when m.state='deleting' then 'deleting' else 'quarantining' end
   from due where m.id=due.id returning m.*
  )
  insert into jobs_private.media_cleanup_queue(source_kind,source_id,source_bucket,source_key,size_bytes,mode,deletion_key)
   select 'candidate',id,bucket,object_path,size_bytes,case when state='deleting' then 'permanent' else 'quarantine' end,'jobs/'||p_namespace||'/deletion/candidate/'||id from claimed
   on conflict(source_kind,source_id) do nothing;
 end if;
 with due as (
  select u.id from jobs_private.jobs_avatar_uploads u where u.storage_provider='r2' and u.state in('pending','retired')
   and (p_owner is null or u.user_id=p_owner) and u.retry_at<=now()
   and u.storage_key like 'jobs/'||p_namespace||'/avatars/%'
   and not exists(select 1 from public.jobs_avatar_profiles p where p.user_id=u.user_id and p.path=u.path)
   order by (u.retirement_mode='permanent') desc,u.retry_at limit 4 for update skip locked
 ), claimed as (
  update jobs_private.jobs_avatar_uploads u set state='deleting' from due where u.id=due.id returning u.*
 )
 insert into jobs_private.media_cleanup_queue(source_kind,source_id,source_bucket,source_key,size_bytes,mode,deletion_key)
  select 'avatar',id,'garyjobs-r2-profile-photos',storage_key,size_bytes,retirement_mode,'jobs/'||p_namespace||'/deletion/avatar/'||id from claimed
  on conflict(source_kind,source_id) do nothing;
 return query with due as (
  select q.id from jobs_private.media_cleanup_queue q where
   (q.source_kind<>'vacancy' or q.phase='done') and q.lease_until<=now()
   and (q.phase in('claimed','copied') or q.phase='done' and q.mode='quarantine' and q.expires_at<=now())
   and q.deletion_key like 'jobs/'||p_namespace||'/deletion/%'
   and (p_owner is null or q.source_kind='avatar' and exists(select 1 from jobs_private.jobs_avatar_uploads u where u.id=q.source_id and u.user_id=p_owner))
  order by (q.mode='permanent') desc,q.created_at limit 4 for update skip locked
 ), leased as (
  update jobs_private.media_cleanup_queue q set lease_until=now()+interval '15 minutes' from due where q.id=due.id returning q.*
 ) select to_jsonb(leased) from leased;
end;
$$;

create or replace function public.jobs_media_cleanup_finish(p_id uuid,p_action text) returns boolean
language plpgsql security definer set search_path='' as $$
declare q jobs_private.media_cleanup_queue;
begin
 select * into q from jobs_private.media_cleanup_queue where id=p_id for update;
 if not found then return false; end if;
 if p_action='retry' then update jobs_private.media_cleanup_queue set lease_until=now()+interval '1 minute' where id=q.id;return true; end if;
 if p_action='absent' and q.phase='claimed' then
  update jobs_private.media_cleanup_queue set mode='permanent' where id=q.id;return true;
 elsif p_action='copied' and q.mode='quarantine' and q.phase in('claimed','copied') then
  update jobs_private.media_cleanup_queue set phase='copied' where id=q.id;return true;
 elsif p_action='expired' and q.phase='done' and q.mode='quarantine' and q.expires_at<=now() then
  update jobs_private.media_cleanup_queue set phase='expired',finished_at=now() where id=q.id;return true;
 elsif p_action='finish' and (q.phase='copied' or q.mode='permanent' and q.phase='claimed') then
  if q.source_kind='candidate' then
   delete from public.jobs_application_documents where candidate_media_id=q.source_id;
   delete from jobs_private.candidate_media where id=q.source_id and state in('deleting','quarantining');
  elsif q.source_kind='avatar' then
   delete from jobs_private.jobs_avatar_uploads u where u.id=q.source_id and u.storage_provider='r2' and u.state='deleting'
    and not exists(select 1 from public.jobs_avatar_profiles p where p.user_id=u.user_id and p.path=u.path);
  end if;
  if q.source_kind='candidate' and exists(select 1 from jobs_private.candidate_media where id=q.source_id) then return false;end if;
  if q.source_kind='avatar' and exists(select 1 from jobs_private.jobs_avatar_uploads where id=q.source_id) then return false;end if;
  update jobs_private.media_cleanup_queue set phase='done',finished_at=now(),expires_at=case when q.mode='quarantine' then now()+interval '7 days' end,lease_until=now() where id=q.id;
  return true;
 end if;
 return false;
end;
$$;

-- The report covers every stored file, so only protected Jobs Owners may read it.
create or replace function public.jobs_media_catalogue(p_actor uuid,p_namespace text,p_bucket text,p_view text,p_query text,p_offset integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; cleanup_schedule jsonb;
begin
 if not jobs_private.staff_identity_eligible(p_actor) or not exists(select 1 from jobs_private.staff_members s where s.user_id=p_actor and s.active and s.role='admin' and s.protected) then
   raise exception 'jobs.forbidden' using errcode='42501';end if;
 if p_namespace !~ '^[a-z0-9-]{1,80}$' or p_view not in('inventory','recovery','missing','review','history') or coalesce(p_offset,0)<0 or length(coalesce(p_query,''))>200
   then raise exception 'jobs.media_invalid' using errcode='23514';end if;
 if to_regclass('cron.job') is not null then
   execute 'select jsonb_build_object(''active'',active,''schedule'',schedule) from cron.job where jobname=$1'
   into cleanup_schedule using 'gary-jobs-media-cleanup';
 end if;
 with classified as materialized (
  select r.id,r.provider,r.bucket,r.kind,r.size_bytes,r.created_at,
   case when r.status in('active','published','draft','recoverable') and
      (r.provider='supabase' and not exists(select 1 from storage.objects o where o.bucket_id=r.bucket and o.name=r.object_key)
       or r.provider='r2' and exists(select 1 from jobs_private.vacancy_r2_scans s where s.bucket=r.bucket and s.last_completed_started_at>=r.verified_at)
        and not exists(select 1 from jobs_private.vacancy_r2_inventory i where i.bucket=r.bucket and i.object_key=r.object_key and i.missing_at is null))
      then 'missing'
    when r.provider='r2' and exists(select 1 from jobs_private.vacancy_r2_inventory i where i.bucket=r.bucket and i.object_key=r.object_key and i.missing_at is null
       and (r.size_bytes is not null and i.size_bytes<>r.size_bytes or r.etag is not null and i.etag<>r.etag)) then 'mismatch'
    else r.status end as status
  from jobs_private.media_registry r
 ), recovery as (
  select q.id::text,'r2'::text as provider,'garyjobs-r2-deletion'::text as bucket,q.source_kind as kind,q.size_bytes,q.created_at,
   case when q.phase='done' then 'quarantined' else 'quarantining' end as status
  from jobs_private.media_cleanup_queue q where q.mode='quarantine' and q.phase in('claimed','copied','done')
 ), review as (
  select md5(i.bucket||':'||i.object_key) as id,'r2'::text as provider,i.bucket,'unregistered'::text as kind,i.size_bytes,i.modified_at as created_at,'unregistered'::text as status
  from jobs_private.vacancy_r2_inventory i where i.missing_at is null and i.object_key like 'jobs/'||p_namespace||'/%'
   and not exists(select 1 from jobs_private.media_registry r where r.provider='r2' and r.bucket=i.bucket and r.object_key=i.object_key)
   and not exists(select 1 from jobs_private.media_cleanup_queue q where (i.bucket=q.source_bucket and q.source_key=i.object_key or i.bucket='garyjobs-r2-deletion' and q.deletion_key=i.object_key) and q.phase<>'expired')
 ), history as (
  select q.source_id::text as id,'r2'::text as provider,q.source_bucket as bucket,q.source_kind as kind,q.size_bytes,q.finished_at as created_at,
   case when q.phase='expired' then 'expired' when q.mode='quarantine' then 'quarantined' else 'deleted' end as status
  from jobs_private.media_cleanup_queue q where q.phase in('done','expired')
  union all select r.id::text,r.provider,r.bucket,'vacancy',r.size_bytes,r.deleted_at,'deleted' from jobs_private.vacancy_image_removals r
  where not exists(select 1 from jobs_private.media_cleanup_queue q where q.source_kind='vacancy' and q.source_id=r.id)
 ), rows as (
  select * from classified where p_view='inventory' or p_view='recovery' and status in('pending','retired','abandoned','recoverable','deleting','quarantining')
     or p_view='missing' and status='missing' or p_view='review' and status='mismatch'
  union all select * from recovery where p_view in('inventory','recovery')
  union all select * from review where p_view='review'
  union all select * from history where p_view='history'
 ), filtered as materialized (
  select * from rows r where (coalesce(p_bucket,'')='' or r.bucket=p_bucket) and
   (coalesce(p_query,'')='' or strpos(lower(concat_ws(' ',r.id,r.kind,r.status,r.bucket)),lower(p_query))>0)
 ), page as (select * from filtered order by created_at desc,id,bucket limit 30 offset coalesce(p_offset,0))
 select jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(page)||
   case when page.status='unregistered' then jsonb_build_object('object_key',(
     select i.object_key from jobs_private.vacancy_r2_inventory i where i.bucket=page.bucket and md5(i.bucket||':'||i.object_key)=page.id
     and i.object_key like 'jobs/'||p_namespace||'/%' limit 1)) else '{}'::jsonb end) from page),'[]'::jsonb),'total',(select count(*) from filtered),'canCleanup',true,
 'buckets',(select jsonb_agg(jsonb_build_object('provider',b.provider,'bucket',b.bucket,
  'registered',(select count(*) from classified c where c.bucket=b.bucket and c.provider=b.provider)+(select count(*) from recovery q where q.bucket=b.bucket and q.provider=b.provider),
  'bytes',(select coalesce(sum(c.size_bytes),0) from classified c where c.bucket=b.bucket and c.provider=b.provider)+(select coalesce(sum(q.size_bytes),0) from recovery q where q.bucket=b.bucket and q.provider=b.provider),
  'missing',(select count(*) from classified c where c.bucket=b.bucket and c.provider=b.provider and c.status='missing'),
  'pending',(select count(*) from classified c where c.bucket=b.bucket and c.provider=b.provider and c.status in('pending','deleting','quarantining','retired','abandoned'))+(select count(*) from recovery q where q.bucket=b.bucket and q.status='quarantining'),
  'quarantined',(select count(*) from recovery q where q.bucket=b.bucket and q.status='quarantined'),
  'scan',(select jsonb_build_object('completedAt',s.last_completed_at,'scanning',s.completed_at is null,'failedAt',s.failed_at,
     'physicalObjects',(select count(*) from jobs_private.vacancy_r2_inventory i where i.bucket=b.bucket and i.missing_at is null),
     'physicalBytes',(select coalesce(sum(i.size_bytes),0) from jobs_private.vacancy_r2_inventory i where i.bucket=b.bucket and i.missing_at is null))
     from jobs_private.vacancy_r2_scans s where s.bucket=b.bucket and b.provider='r2')
 )) from (select distinct provider,bucket from classified union values
  ('r2','garyjobs-r2-vacancy-images'),('r2','garyjobs-r2-candidate-cvs'),('r2','garyjobs-r2-profile-photos'),('r2','garyjobs-r2-deletion'),
  ('supabase','jobs-vacancy-images'),('supabase','jobs-cv'),('supabase','gary-jobs-profile-photos')) b),
 'config',jsonb_build_object('vacancy',(select provider from jobs_private.vacancy_image_storage_settings where singleton),
   'candidate',(select enabled from jobs_private.candidate_media_settings where singleton),
   'avatar',(select avatar_enabled from jobs_private.media_r2_settings where singleton)),
 'schedule',cleanup_schedule
 ) into result;
 return result;
end;
$$;

create or replace function public.jobs_media_admin_action(p_actor uuid,p_namespace text,p_action text,p_id text,p_bucket text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare q jobs_private.media_cleanup_queue; observed jobs_private.vacancy_r2_inventory; asset_id uuid;
begin
 if not jobs_private.staff_identity_eligible(p_actor) or not exists(select 1 from jobs_private.staff_members s where s.user_id=p_actor and s.active and s.role='admin' and s.protected)
   then raise exception 'jobs.forbidden' using errcode='42501';end if;
 if p_namespace !~ '^[a-z0-9-]{1,80}$' then raise exception 'jobs.media_invalid' using errcode='23514';end if;
 if p_action='expire_now' then
  update jobs_private.media_cleanup_queue set expires_at=now(),lease_until=now()+interval '15 minutes'
   where id=p_id::uuid and phase='done' and mode='quarantine' and lease_until<=now()
   and deletion_key like 'jobs/'||p_namespace||'/deletion/%' returning * into q;
  if not found then raise exception 'jobs.media_busy' using errcode='55000';end if;
 elsif p_action='quarantine_unregistered' then
  if p_bucket not in('garyjobs-r2-candidate-cvs','garyjobs-r2-profile-photos','garyjobs-r2-deletion') then raise exception 'jobs.media_invalid' using errcode='23514';end if;
  select i.* into observed from jobs_private.vacancy_r2_inventory i join jobs_private.vacancy_r2_scans s on s.bucket=i.bucket
   where i.bucket=p_bucket and md5(i.bucket||':'||i.object_key)=p_id and i.object_key like 'jobs/'||p_namespace||'/%'
    and i.missing_at is null and i.modified_at<now()-interval '1 day' and i.size_bytes<=10485760 and s.last_completed_at is not null for update of i;
  if not found or exists(select 1 from jobs_private.media_registry r where r.provider='r2' and r.bucket=observed.bucket and r.object_key=observed.object_key)
    or exists(select 1 from jobs_private.media_cleanup_queue c where c.source_bucket=observed.bucket and c.source_key=observed.object_key or c.deletion_key=observed.object_key)
    then raise exception 'jobs.media_busy' using errcode='55000';end if;
  asset_id:=gen_random_uuid();
  insert into jobs_private.media_cleanup_queue(source_kind,source_id,source_bucket,source_key,size_bytes,source_etag,mode,deletion_key,lease_until)
   values('unregistered',asset_id,observed.bucket,observed.object_key,observed.size_bytes,observed.etag,'quarantine','jobs/'||p_namespace||'/deletion/unregistered/'||asset_id,now()+interval '15 minutes') returning * into q;
 else raise exception 'jobs.media_invalid' using errcode='23514';
 end if;
 return to_jsonb(q);
end;
$$;

drop policy jobs_media_object_read on storage.objects;
drop policy jobs_media_object_insert on storage.objects;
drop function public.jobs_media_cms_reference(uuid);
drop table public.jobs_cms_media;
drop table jobs_private.cms_r2_uploads;
alter table jobs_private.media_r2_settings drop column cms_enabled;
alter table jobs_private.media_cleanup_queue drop constraint media_cleanup_queue_source_kind_check;
alter table jobs_private.media_cleanup_queue add constraint media_cleanup_queue_source_kind_check
 check(source_kind in('candidate','avatar','vacancy','unregistered'));
delete from jobs_private.vacancy_r2_inventory where bucket='garyjobs-r2-jobs-media';
delete from jobs_private.vacancy_r2_scans where bucket='garyjobs-r2-jobs-media';

notify pgrst,'reload schema';
commit;

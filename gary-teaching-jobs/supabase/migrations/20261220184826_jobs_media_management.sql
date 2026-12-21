begin;

-- New uploads are enabled only after the corresponding worker is deployed.
create table jobs_private.media_r2_settings(
 singleton boolean primary key default true check(singleton),
 cms_enabled boolean not null default false,
 avatar_enabled boolean not null default false
);
insert into jobs_private.media_r2_settings default values;
alter table jobs_private.media_r2_settings enable row level security;
revoke all on jobs_private.media_r2_settings from public,anon,authenticated;

create table jobs_private.cms_r2_uploads(
 id uuid primary key default gen_random_uuid(),
 actor uuid not null,
 object_key text not null unique,
 file_name text not null check(char_length(file_name) between 1 and 200),
 mime_type text not null check(mime_type in ('image/jpeg','image/png','image/webp','image/avif')),
 size_bytes integer not null check(size_bytes between 1 and 8388608),
 alt_en text not null check(char_length(trim(alt_en)) between 2 and 500),
 alt_vi text not null check(char_length(trim(alt_vi)) between 2 and 500),
 fingerprint text not null check(fingerprint ~ '^[a-f0-9]{64}$'),
 state text not null default 'pending' check(state in ('pending','ready','deleting')),
 lease_until timestamptz not null default now(),
 created_at timestamptz not null default now(),
 ready_at timestamptz,
 unique(actor,fingerprint,alt_en,alt_vi)
);
alter table jobs_private.cms_r2_uploads enable row level security;
revoke all on jobs_private.cms_r2_uploads from public,anon,authenticated;
alter table public.jobs_cms_media add column storage_provider text not null default 'supabase' check(storage_provider in('supabase','r2'));
alter policy jobs_media_insert on public.jobs_cms_media with check(
 storage_provider='supabase' and jobs_private.can_manage_admins() and created_by=auth.uid() and object_path like auth.uid()::text||'/%'
);

alter table jobs_private.jobs_avatar_uploads
 add column storage_provider text not null default 'supabase' check(storage_provider in('supabase','r2')),
 add column storage_key text unique,
 add column size_bytes integer check(size_bytes between 1 and 102400),
 add column fingerprint text check(fingerprint ~ '^[a-f0-9]{64}$'),
 add column retirement_mode text not null default 'quarantine' check(retirement_mode in('permanent','quarantine')),
 add column created_at timestamptz not null default now(),
 add constraint jobs_avatar_provider_locator check(storage_provider='supabase' or (storage_key is not null and size_bytes is not null and fingerprint is not null));
alter table public.jobs_avatar_profiles add column storage_provider text not null default 'supabase' check(storage_provider in('supabase','r2'));
create function jobs_private.jobs_avatar_set_provider() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 new.storage_provider:=coalesce((select u.storage_provider from jobs_private.jobs_avatar_uploads u where u.user_id=new.user_id and u.path=new.path),'supabase');
 return new;
end;
$$;
create trigger jobs_avatar_provider before insert or update of path on public.jobs_avatar_profiles for each row execute function jobs_private.jobs_avatar_set_provider();
revoke all on function jobs_private.jobs_avatar_set_provider() from public,anon,authenticated;

create function public.jobs_media_r2_config() returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('cms',s.cms_enabled and jobs_private.can_manage_admins(),'avatar',s.avatar_enabled and jobs_private.staff_identity_eligible(auth.uid()))
 from jobs_private.media_r2_settings s where singleton
$$;
revoke all on function public.jobs_media_r2_config() from public,anon,authenticated;
grant execute on function public.jobs_media_r2_config() to authenticated;

-- The Edge Function authenticates the actor independently. These service-only
-- operations preserve the existing Owner restriction for editorial media and
-- the self-only account-photo boundary.
create function public.jobs_media_upload_action(p_actor uuid,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 settings jobs_private.media_r2_settings; actor_owner boolean;
 cms jobs_private.cms_r2_uploads; av jobs_private.jobs_avatar_uploads;
 old public.jobs_avatar_profiles; media_id uuid; expected uuid; ns text; key text;
begin
 if not jobs_private.staff_identity_eligible(p_actor) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 select * into strict settings from jobs_private.media_r2_settings where singleton;
 actor_owner:=exists(select 1 from jobs_private.staff_members s where s.user_id=p_actor and s.active and s.role='admin' and s.protected);
 ns:=p_data->>'namespace';
 if p_action in ('cms_reserve','avatar_reserve') and coalesce(ns,'') !~ '^[a-z0-9-]{1,80}$' then raise exception 'jobs.media_invalid' using errcode='23514'; end if;
 if p_action like 'cms_%' then
  if not actor_owner then raise exception 'jobs.forbidden' using errcode='42501'; end if;
  if p_action='cms_reserve' then
   if not settings.cms_enabled then raise exception 'jobs.media_disabled' using errcode='55000'; end if;
   media_id:=gen_random_uuid();
   insert into jobs_private.cms_r2_uploads(id,actor,object_key,file_name,mime_type,size_bytes,alt_en,alt_vi,fingerprint)
   values(media_id,p_actor,'jobs/'||ns||'/cms/'||media_id,p_data->>'file_name',p_data->>'mime_type',(p_data->>'size_bytes')::integer,
     p_data->>'alt_en',p_data->>'alt_vi',p_data->>'fingerprint')
   on conflict(actor,fingerprint,alt_en,alt_vi) do nothing;
   select * into strict cms from jobs_private.cms_r2_uploads u where u.actor=p_actor and u.fingerprint=p_data->>'fingerprint'
     and u.alt_en=p_data->>'alt_en' and u.alt_vi=p_data->>'alt_vi' for update;
   if (cms.mime_type,cms.size_bytes) is distinct from (p_data->>'mime_type',(p_data->>'size_bytes')::integer) then raise exception 'jobs.media_invalid' using errcode='23514'; end if;
   if cms.state='ready' then return to_jsonb(cms); end if;
   if cms.state<>'pending' or cms.lease_until>now() then raise exception 'jobs.media_busy' using errcode='55000'; end if;
   update jobs_private.cms_r2_uploads set lease_until=now()+interval '10 minutes' where id=cms.id returning * into cms;
   return to_jsonb(cms);
  elsif p_action='cms_ready' then
   select * into cms from jobs_private.cms_r2_uploads u where u.id=(p_data->>'id')::uuid and u.actor=p_actor for update;
   if not found or cms.state<>'pending' or cms.lease_until<=now() then raise exception 'jobs.media_busy' using errcode='55000'; end if;
   insert into public.jobs_cms_media(id,object_path,file_name,mime_type,size_bytes,alt_en,alt_vi,created_by,storage_provider)
   values(cms.id,cms.object_key,cms.file_name,cms.mime_type,cms.size_bytes,cms.alt_en,cms.alt_vi,cms.actor,'r2');
   update jobs_private.cms_r2_uploads set state='ready',ready_at=now(),lease_until=now() where id=cms.id returning * into cms;
   return to_jsonb(cms);
  end if;
 else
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
 end if;
 raise exception 'jobs.media_invalid' using errcode='23514';
end;
$$;
revoke all on function public.jobs_media_upload_action(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.jobs_media_upload_action(uuid,text,jsonb) to service_role;

-- Public CMS assets have stable URLs, matching the existing media library's
-- copy-link behavior. The provider locator is accessible only to the worker.
create function public.jobs_media_cms_reference(p_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select to_jsonb(u) from jobs_private.cms_r2_uploads u join public.jobs_cms_media m on m.id=u.id
 where u.id=p_id and u.state='ready' and m.storage_provider='r2'
$$;
revoke all on function public.jobs_media_cms_reference(uuid) from public,anon,authenticated;
grant execute on function public.jobs_media_cms_reference(uuid) to service_role;

-- Candidate quarantine claims must fence the existing explicit-delete RPC.
alter table jobs_private.candidate_media drop constraint candidate_media_state_check;
alter table jobs_private.candidate_media add constraint candidate_media_state_check check(state in ('pending','ready','deleting','quarantining'));
create function jobs_private.candidate_quarantine_fence() returns trigger language plpgsql set search_path='' as $$
begin
 if old.state='quarantining' and new.state<>'quarantining' then raise exception 'jobs.media_busy' using errcode='55000'; end if;
 if old.state<>'deleting' and new.state='deleting' then new.lease_until:=now()+interval '10 minutes';end if;
 return new;
end;
$$;
create trigger jobs_candidate_quarantine_guard before update on jobs_private.candidate_media for each row execute function jobs_private.candidate_quarantine_fence();
revoke all on function jobs_private.candidate_quarantine_fence() from public,anon,authenticated;

-- Durable lifecycle receipts survive the removal of the reference row.
create table jobs_private.media_cleanup_queue(
 id uuid primary key default gen_random_uuid(),
 source_kind text not null check(source_kind in('candidate','avatar','cms','vacancy','unregistered')),
 source_id uuid not null,
 source_bucket text not null,
 source_key text not null,
 size_bytes bigint,
 source_etag text,
 mode text not null check(mode in('quarantine','permanent')),
 deletion_key text not null unique,
 phase text not null default 'claimed' check(phase in('claimed','copied','done','expired')),
 lease_until timestamptz not null default now(),
 expires_at timestamptz,
 created_at timestamptz not null default now(),
 finished_at timestamptz,
 unique(source_kind,source_id)
);
alter table jobs_private.media_cleanup_queue enable row level security;
revoke all on jobs_private.media_cleanup_queue from public,anon,authenticated;

-- Explicit user deletion still removes its source directly. Keep a receipt
-- when the candidate registry confirms absence, without creating a copy.
create function jobs_private.record_candidate_media_deletion() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if old.state='deleting' then
  insert into jobs_private.media_cleanup_queue(source_kind,source_id,source_bucket,source_key,size_bytes,mode,deletion_key,phase,finished_at)
  values('candidate',old.id,old.bucket,old.object_path,old.size_bytes,'permanent','receipt/'||old.id,'done',now())
  on conflict(source_kind,source_id) do nothing;
 end if;
 return old;
end;
$$;
create trigger jobs_candidate_media_deletion_receipt after delete on jobs_private.candidate_media for each row execute function jobs_private.record_candidate_media_deletion();
revoke all on function jobs_private.record_candidate_media_deletion() from public,anon,authenticated;

-- The worker claims bounded batches. Unregistered physical objects are never
-- assumed to be abandoned, because both project environments share buckets.
create function public.jobs_media_cleanup_claim(p_namespace text,p_owner uuid default null) returns setof jsonb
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
  with due as (
   select u.id from jobs_private.cms_r2_uploads u where u.state='pending' and u.created_at<now()-interval '1 day' and u.lease_until<=now()
   and u.object_key like 'jobs/'||p_namespace||'/cms/%' order by u.created_at limit 4 for update skip locked
  ), claimed as (
   update jobs_private.cms_r2_uploads u set state='deleting' from due where u.id=due.id returning u.*
  )
  insert into jobs_private.media_cleanup_queue(source_kind,source_id,source_bucket,source_key,size_bytes,mode,deletion_key)
   select 'cms',id,'garyjobs-r2-jobs-media',object_key,size_bytes,'quarantine','jobs/'||p_namespace||'/deletion/cms/'||id from claimed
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
revoke all on function public.jobs_media_cleanup_claim(text,uuid) from public,anon,authenticated;
grant execute on function public.jobs_media_cleanup_claim(text,uuid) to service_role;

create function public.jobs_media_cleanup_finish(p_id uuid,p_action text) returns boolean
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
  elsif q.source_kind='cms' then
   delete from jobs_private.cms_r2_uploads where id=q.source_id and state='deleting' and not exists(select 1 from public.jobs_cms_media where id=q.source_id);
  elsif q.source_kind='avatar' then
   delete from jobs_private.jobs_avatar_uploads u where u.id=q.source_id and u.storage_provider='r2' and u.state='deleting'
    and not exists(select 1 from public.jobs_avatar_profiles p where p.user_id=u.user_id and p.path=u.path);
  end if;
  if q.source_kind='candidate' and exists(select 1 from jobs_private.candidate_media where id=q.source_id) then return false;end if;
  if q.source_kind='cms' and exists(select 1 from jobs_private.cms_r2_uploads where id=q.source_id) then return false;end if;
  if q.source_kind='avatar' and exists(select 1 from jobs_private.jobs_avatar_uploads where id=q.source_id) then return false;end if;
  update jobs_private.media_cleanup_queue set phase='done',finished_at=now(),expires_at=case when q.mode='quarantine' then now()+interval '7 days' end,lease_until=now() where id=q.id;
  return true;
 end if;
 return false;
end;
$$;
revoke all on function public.jobs_media_cleanup_finish(uuid,text) from public,anon,authenticated;
grant execute on function public.jobs_media_cleanup_finish(uuid,text) to service_role;

-- Register vacancy quarantine only under the existing verified cleanup claim.
create function public.jobs_media_vacancy_quarantine(p_id uuid,p_claim uuid,p_namespace text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare asset jobs_private.vacancy_images; q jobs_private.media_cleanup_queue;
begin
 select * into asset from jobs_private.vacancy_images where id=p_id and storage_provider='r2' and delete_kind='cleanup' and delete_token=p_claim for update;
 if not found or not public.jobs_vacancy_image_cleanup_allowed(p_id,p_claim) or p_namespace !~ '^[a-z0-9-]{1,80}$' then raise exception 'jobs.forbidden' using errcode='42501';end if;
 insert into jobs_private.media_cleanup_queue(source_kind,source_id,source_bucket,source_key,size_bytes,mode,deletion_key)
 values('vacancy',asset.id,asset.storage_bucket,asset.id::text,asset.size_bytes,'quarantine','jobs/'||p_namespace||'/deletion/vacancy/'||asset.id)
 on conflict(source_kind,source_id) do nothing;
 select * into strict q from jobs_private.media_cleanup_queue where source_kind='vacancy' and source_id=asset.id;
 return to_jsonb(q);
end;
$$;
revoke all on function public.jobs_media_vacancy_quarantine(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.jobs_media_vacancy_quarantine(uuid,uuid,text) to service_role;

create or replace function public.jobs_vacancy_image_cleanup_claim_managed()
returns setof jsonb language sql security definer set search_path='' as $$
 with candidates as (
  select i.id from jobs_private.vacancy_images i
  where ((i.state='discarding' and i.delete_kind='forget') or
    ((i.attached_at is null or i.vacancy_id is null) and i.created_at<now()-interval '1 day'))
   and (i.delete_until is null or i.delete_until<=now())
   and (i.upload_until is null or i.upload_until<=now())
   and not exists(select 1 from public.jobs_cms_entries d where d.id=i.vacancy_id and jobs_private.vacancy_gallery_has(d.data,i.id))
   and not exists(select 1 from public.jobs_public_content p where p.id=i.vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id))
  order by (i.delete_kind='forget') desc nulls last,i.created_at,i.id limit 50 for update skip locked
 ), claimed as (
  update jobs_private.vacancy_images i set state='discarding',delete_token=gen_random_uuid(),
   delete_until=clock_timestamp()+interval '15 minutes',delete_kind=coalesce(i.delete_kind,'cleanup')
  where i.id in(select id from candidates) returning i as image
 ) select jobs_private.vacancy_image_locator(c.image)||jsonb_build_object('claim_token',(c.image).delete_token,'delete_kind',(c.image).delete_kind) from claimed c;
$$;

create or replace function public.jobs_avatar_maintenance(
  p_action text,p_owner uuid default null,p_id uuid default null,p_remove boolean default false,p_token uuid default null
) returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb;
begin
  case p_action
    when 'reserve' then
      insert into jobs_private.jobs_avatar_uploads(id,user_id,removing)
      values(p_id,p_owner,p_remove) returning jsonb_build_object('id',id,'path',path) into result;
      return result;
    when 'abandon' then
      -- The commit might have succeeded even if its response was lost.
      update jobs_private.jobs_avatar_uploads set state='retired'
      where storage_provider='supabase' and id=p_id and user_id=p_owner and state='pending';
      return 'null'::jsonb;
    when 'claim' then
      with due as (
        select u.id from jobs_private.jobs_avatar_uploads u
        where u.storage_provider='supabase' and (p_owner is null or u.user_id=p_owner)
          and not u.removing and u.retry_at<=now()
          and u.state in ('pending','retired','deleting')
          and not exists (select 1 from public.jobs_avatar_profiles p where p.user_id=u.user_id and p.path=u.path)

          and (jobs_private.jobs_avatar_object_owned(u.path,u.user_id,u.id)
            or (u.state='deleting' and not exists (select 1 from storage.objects o where o.bucket_id='gary-jobs-profile-photos' and o.name=u.path)))
        order by u.retry_at,u.id limit 8 for update of u skip locked
      ), claimed as (
        update jobs_private.jobs_avatar_uploads u
        set state='deleting',cleanup_token=gen_random_uuid(),retry_at=now()+interval '15 minutes'
        from due where u.id=due.id
        returning u.id,u.path,u.cleanup_token,exists (select 1 from storage.objects o where o.bucket_id='gary-jobs-profile-photos' and o.name=u.path) as remove_object
      )
      select coalesce(jsonb_agg(to_jsonb(claimed)),'[]'::jsonb) into result from claimed;
      return result;
    when 'finish' then
      delete from jobs_private.jobs_avatar_uploads u
      where u.storage_provider='supabase' and u.id=p_id and u.state='deleting' and u.cleanup_token=p_token
        and not exists (select 1 from storage.objects o where o.bucket_id='gary-jobs-profile-photos' and o.name=u.path);
      return to_jsonb(found);
    else
      raise exception 'Unknown avatar maintenance action' using errcode='22023';
  end case;
end;
$$;

-- All registered media, including historical Supabase objects. File names and
-- private user/path values remain in the registry; the site-wide report returns
-- only opaque media IDs, file types and operational status.
create view jobs_private.media_registry as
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
 union all select u.id::text,'r2','garyjobs-r2-jobs-media',u.object_key,'cms',u.size_bytes,u.created_at,coalesce(u.ready_at,u.created_at),
   case when u.state='ready' then 'active' else u.state end,null from jobs_private.cms_r2_uploads u
 union all select m.id::text,'supabase','jobs-media',m.object_path,'cms',m.size_bytes,m.created_at,m.created_at,'active',null
   from public.jobs_cms_media m where m.storage_provider='supabase'
 union all select u.id::text,u.storage_provider,case when u.storage_provider='r2' then 'garyjobs-r2-profile-photos' else 'gary-jobs-profile-photos' end,
   coalesce(u.storage_key,u.path),'avatar',u.size_bytes,u.created_at,u.created_at,u.state,null from jobs_private.jobs_avatar_uploads u where not u.removing;
revoke all on jobs_private.media_registry from public,anon,authenticated,service_role;

create function public.jobs_media_catalogue(p_actor uuid,p_namespace text,p_bucket text,p_view text,p_query text,p_offset integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; owner_access boolean; cleanup_schedule jsonb;
begin
 if not jobs_private.staff_identity_eligible(p_actor) or not exists(select 1 from jobs_private.staff_members s where s.user_id=p_actor and s.active and s.role='admin') then
   raise exception 'jobs.forbidden' using errcode='42501';end if;
 if p_namespace !~ '^[a-z0-9-]{1,80}$' or p_view not in('inventory','recovery','missing','review','history') or coalesce(p_offset,0)<0 or length(coalesce(p_query,''))>200
   then raise exception 'jobs.media_invalid' using errcode='23514';end if;
 owner_access:=exists(select 1 from jobs_private.staff_members s where s.user_id=p_actor and s.active and s.role='admin' and s.protected);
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
   case when owner_access and page.status='unregistered' then jsonb_build_object('object_key',(
     select i.object_key from jobs_private.vacancy_r2_inventory i where i.bucket=page.bucket and md5(i.bucket||':'||i.object_key)=page.id
     and i.object_key like 'jobs/'||p_namespace||'/%' limit 1)) else '{}'::jsonb end) from page),'[]'::jsonb),'total',(select count(*) from filtered),'canCleanup',owner_access,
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
  ('r2','garyjobs-r2-vacancy-images'),('r2','garyjobs-r2-candidate-cvs'),('r2','garyjobs-r2-profile-photos'),('r2','garyjobs-r2-jobs-media'),('r2','garyjobs-r2-deletion'),
  ('supabase','jobs-vacancy-images'),('supabase','jobs-cv'),('supabase','jobs-media'),('supabase','gary-jobs-profile-photos')) b),
 'config',jsonb_build_object('vacancy',(select provider from jobs_private.vacancy_image_storage_settings where singleton),
   'candidate',(select enabled from jobs_private.candidate_media_settings where singleton),
   'cms',(select cms_enabled from jobs_private.media_r2_settings where singleton),
   'avatar',(select avatar_enabled from jobs_private.media_r2_settings where singleton)),
 'schedule',cleanup_schedule
 ) into result;
 return result;
end;
$$;
revoke all on function public.jobs_media_catalogue(uuid,text,text,text,text,integer) from public,anon,authenticated;
grant execute on function public.jobs_media_catalogue(uuid,text,text,text,text,integer) to service_role;

create or replace function public.jobs_vacancy_media_catalogue(p_view text,p_query text default '',p_offset integer default 0)
returns jsonb language plpgsql security definer set search_path='' as $$
declare result jsonb; cleanup_schedule jsonb;
begin
  if not jobs_private.can_manage_admins() then raise exception 'jobs.forbidden' using errcode='42501'; end if;
  if p_view not in ('inventory','recovery','missing','review','history') or length(coalesce(p_query,''))>200 or p_offset<0 then
    raise exception 'jobs.inventory_invalid' using errcode='22023';
  end if;
  if to_regclass('cron.job') is not null then
    execute 'select jsonb_build_object(''active'',active,''schedule'',schedule) from cron.job where jobname=$1'
      into cleanup_schedule using 'gary-jobs-vacancy-image-cleanup';
  end if;
  with registry as materialized (
    select i.id,i.vacancy_id,i.storage_provider as provider,i.storage_bucket as bucket,i.id::text as object_key,i.size_bytes::bigint,
      i.created_at as timestamp,d.title_en,d.title_vi,
      exists(select 1 from public.jobs_public_content p where p.id=i.vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id)) as published,
      exists(select 1 from public.jobs_cms_entries e where e.id=i.vacancy_id and jobs_private.vacancy_gallery_has(e.data,i.id)) as draft,
      i.state,
      case when i.state<>'ready' then false
        when i.storage_provider='supabase' then not exists(select 1 from storage.objects o where o.bucket_id=i.storage_bucket and o.name=i.id::text)
        else exists(select 1 from jobs_private.vacancy_r2_scans s where s.bucket=i.storage_bucket and s.last_completed_started_at>=coalesce(i.storage_ready_at,i.created_at)
          and not exists(select 1 from jobs_private.vacancy_r2_inventory o where o.bucket=i.storage_bucket and o.object_key=i.id::text and o.missing_at is null))
      end as missing,
      i.storage_provider='r2' and exists(select 1 from jobs_private.vacancy_r2_inventory o
        where o.bucket=i.storage_bucket and o.object_key=i.id::text and o.missing_at is null
          and (o.size_bytes<>i.size_bytes or i.storage_etag is not null and o.etag<>i.storage_etag)) as mismatch
    from jobs_private.vacancy_images i left join public.jobs_cms_entries d on d.id=i.vacancy_id
  ), classified as (
    select r.*,case when r.missing then 'missing' when r.mismatch then 'identity_review' when r.state='discarding' then 'deleting'
      when r.state='pending' then 'pending' when r.vacancy_id is null then 'abandoned' when r.published then 'published' when r.draft then 'draft' else 'recoverable' end as status
    from registry r
  ), rows as (
    select id,vacancy_id,provider,bucket,object_key,size_bytes,timestamp,title_en,title_vi,status,
      state='ready' and not published and not draft and not missing and not mismatch and vacancy_id is not null as can_forget
    from classified where p_view='inventory' or p_view='recovery' and status in ('recoverable','deleting','pending','abandoned') or p_view='missing' and missing or p_view='review' and mismatch
    union all
    select null::uuid,null::uuid,'r2',o.bucket,o.object_key,o.size_bytes,o.modified_at,null::text,null::text,
      case when exists(select 1 from jobs_private.vacancy_image_removals r where r.bucket=o.bucket and r.object_key=o.object_key and r.provider='r2')
      then 'retired_residue' else 'unregistered' end,false
    from jobs_private.vacancy_r2_inventory o where p_view='review' and (o.bucket='garyjobs-r2-vacancy-images' or exists(select 1 from jobs_private.vacancy_image_storage_settings v where v.provider='r2' and v.bucket=o.bucket) or exists(select 1 from jobs_private.vacancy_images v where v.storage_provider='r2' and v.storage_bucket=o.bucket)) and o.missing_at is null and not exists(
      select 1 from jobs_private.vacancy_images i where i.storage_provider='r2' and i.storage_bucket=o.bucket and i.id::text=o.object_key)
    union all
    select r.id,r.vacancy_id,r.provider,r.bucket,r.object_key,r.size_bytes::bigint,r.deleted_at,d.title_en,d.title_vi,'deleted',false
      from jobs_private.vacancy_image_removals r left join public.jobs_cms_entries d on d.id=r.vacancy_id where p_view='history'
  ), filtered as materialized (
    select * from rows where coalesce(p_query,'')='' or strpos(lower(concat_ws(' ',object_key,bucket,title_en,title_vi,status)),lower(p_query))>0
  ), page as (select * from filtered order by timestamp desc,bucket,object_key limit 30 offset p_offset)
  select jsonb_build_object('total',(select count(*) from filtered),'items',coalesce((select jsonb_agg(to_jsonb(page)) from page),'[]'::jsonb),
    'buckets',coalesce((select jsonb_agg(to_jsonb(x)) from (
      select provider,bucket,count(*) as registered,sum(size_bytes) as bytes,count(*) filter(where missing) as missing,
        count(*) filter(where status='recoverable') as recovery,count(*) filter(where status='deleting') as deleting
      from classified group by provider,bucket) x),'[]'::jsonb),
    'scans',coalesce((select jsonb_agg(jsonb_build_object('bucket',s.bucket,'completedAt',s.last_completed_at,'scanning',s.completed_at is null,
      'failedAt',s.failed_at,'failureCode',s.failure_code,
      'objects',(select count(*) from jobs_private.vacancy_r2_inventory o where o.bucket=s.bucket and o.missing_at is null),
      'bytes',(select coalesce(sum(size_bytes),0) from jobs_private.vacancy_r2_inventory o where o.bucket=s.bucket and o.missing_at is null)
    )) from jobs_private.vacancy_r2_scans s where s.bucket='garyjobs-r2-vacancy-images' or exists(select 1 from jobs_private.vacancy_image_storage_settings v where v.provider='r2' and v.bucket=s.bucket) or exists(select 1 from jobs_private.vacancy_images v where v.storage_provider='r2' and v.storage_bucket=s.bucket)),'[]'::jsonb),
    'selectedProvider',(select provider from jobs_private.vacancy_image_storage_settings where singleton),
    'selectedBucket',(select bucket from jobs_private.vacancy_image_storage_settings where singleton),
    'deletionCount',(select count(*) from jobs_private.vacancy_image_removals),'schedule',cleanup_schedule) into result;
  return result;
end;
$$;

create function public.jobs_media_admin_role(p_actor uuid) returns jsonb
language sql stable security definer set search_path='' as $$
 select jsonb_build_object('role',s.role,'protected',s.protected)
 from jobs_private.staff_members s where s.user_id=p_actor and s.active and jobs_private.staff_identity_eligible(p_actor)
$$;
revoke all on function public.jobs_media_admin_role(uuid) from public,anon,authenticated;
grant execute on function public.jobs_media_admin_role(uuid) to service_role;

create function public.jobs_media_admin_action(p_actor uuid,p_namespace text,p_action text,p_id text,p_bucket text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare q jobs_private.media_cleanup_queue; cms jobs_private.cms_r2_uploads; observed jobs_private.vacancy_r2_inventory; asset_id uuid;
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
  if p_bucket not in('garyjobs-r2-candidate-cvs','garyjobs-r2-profile-photos','garyjobs-r2-jobs-media','garyjobs-r2-deletion') then raise exception 'jobs.media_invalid' using errcode='23514';end if;
  select i.* into observed from jobs_private.vacancy_r2_inventory i join jobs_private.vacancy_r2_scans s on s.bucket=i.bucket
   where i.bucket=p_bucket and md5(i.bucket||':'||i.object_key)=p_id and i.object_key like 'jobs/'||p_namespace||'/%'
    and i.missing_at is null and i.modified_at<now()-interval '1 day' and i.size_bytes<=10485760 and s.last_completed_at is not null for update of i;
  if not found or exists(select 1 from jobs_private.media_registry r where r.provider='r2' and r.bucket=observed.bucket and r.object_key=observed.object_key)
    or exists(select 1 from jobs_private.media_cleanup_queue c where c.source_bucket=observed.bucket and c.source_key=observed.object_key or c.deletion_key=observed.object_key)
    then raise exception 'jobs.media_busy' using errcode='55000';end if;
  asset_id:=gen_random_uuid();
  insert into jobs_private.media_cleanup_queue(source_kind,source_id,source_bucket,source_key,size_bytes,source_etag,mode,deletion_key,lease_until)
   values('unregistered',asset_id,observed.bucket,observed.object_key,observed.size_bytes,observed.etag,'quarantine','jobs/'||p_namespace||'/deletion/unregistered/'||asset_id,now()+interval '15 minutes') returning * into q;
 elsif p_action='cms_delete' then
  select * into cms from jobs_private.cms_r2_uploads u where u.id=p_id::uuid and u.state='ready'
   and u.object_key like 'jobs/'||p_namespace||'/cms/%' for update;
  if not found then raise exception 'jobs.media_busy' using errcode='55000';end if;
  if exists(select 1 from public.jobs_cms_entries e where strpos(to_jsonb(e)::text,'?image='||cms.id)>0 or strpos(to_jsonb(e)::text,cms.object_key)>0)
   or exists(select 1 from public.jobs_public_content e where strpos(to_jsonb(e)::text,'?image='||cms.id)>0 or strpos(to_jsonb(e)::text,cms.object_key)>0)
   or exists(select 1 from public.jobs_cms_revisions e where strpos(e.snapshot::text,'?image='||cms.id)>0 or strpos(e.snapshot::text,cms.object_key)>0)
   then raise exception 'jobs.media_referenced' using errcode='PT409';end if;
  -- Stable CMS links are public. An explicit Owner deletion invalidates the
  -- library reference before removal, and the queue records incomplete work.
  delete from public.jobs_cms_media where id=cms.id and storage_provider='r2';
  update jobs_private.cms_r2_uploads set state='deleting' where id=cms.id;
  insert into jobs_private.media_cleanup_queue(source_kind,source_id,source_bucket,source_key,size_bytes,mode,deletion_key,lease_until)
   values('cms',cms.id,'garyjobs-r2-jobs-media',cms.object_key,cms.size_bytes,'permanent','jobs/'||p_namespace||'/deletion/cms/'||cms.id,now()+interval '15 minutes') returning * into q;
 else raise exception 'jobs.media_invalid' using errcode='23514';
 end if;
 return to_jsonb(q);
end;
$$;
revoke all on function public.jobs_media_admin_action(uuid,text,text,text,text) from public,anon,authenticated;
grant execute on function public.jobs_media_admin_action(uuid,text,text,text,text) to service_role;

notify pgrst,'reload schema';
commit;

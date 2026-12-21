begin;

-- Preserve recruitment history and a private audit snapshot when permanently
-- removing the editable vacancy and its public publication.
create table jobs_private.deleted_vacancies (
 id uuid primary key,
 deleted_by uuid not null,
 deleted_at timestamptz not null default now(),
 snapshot jsonb not null,
 revisions jsonb not null
);
alter table jobs_private.deleted_vacancies enable row level security;
revoke all on jobs_private.deleted_vacancies from public,anon,authenticated,service_role;
alter table public.jobs_applications add column deleted_vacancy_id uuid;
alter table jobs_private.vacancy_images add column deleted_vacancy_id uuid;

create function public.jobs_cms_delete_vacancy(p_id uuid,p_expected_version integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare entry public.jobs_cms_entries; photo_count integer;
begin
 if not coalesce(jobs_private.can_manage_staff(),false) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 select * into entry from public.jobs_cms_entries where id=p_id and kind='vacancy' for update;
 if not found then
  if exists(select 1 from jobs_private.deleted_vacancies where id=p_id) then
   return jsonb_build_object('id',p_id,'deleted',true,'photo_count',(select count(*) from jobs_private.vacancy_images where deleted_vacancy_id=p_id));
  end if;
  raise exception 'jobs.not_found' using errcode='P0002';
 end if;
 if entry.version is distinct from p_expected_version then raise exception 'jobs.version_conflict' using errcode='PT409'; end if;
 perform 1 from jobs_private.vacancy_images where vacancy_id=p_id order by id for update;
 -- Let an already active deletion finish before changing its claim.
 if exists(select 1 from jobs_private.vacancy_images where vacancy_id=p_id and state='discarding' and delete_until>now()) then
  raise exception 'jobs.vacancy_delete_busy' using errcode='PT409';
 end if;
 insert into jobs_private.deleted_vacancies(id,deleted_by,snapshot,revisions)
 values(p_id,auth.uid(),to_jsonb(entry),(select coalesce(jsonb_agg(to_jsonb(r) order by r.version),'[]') from public.jobs_cms_revisions r where r.entry_id=p_id));
 update jobs_private.vacancy_images set deleted_vacancy_id=p_id,state='discarding',delete_kind='forget',
  delete_token=gen_random_uuid(),delete_until=clock_timestamp()
 where vacancy_id=p_id;
 get diagnostics photo_count=row_count;
 -- Applications retain their title, ID, stage, documents and events.
 update public.jobs_applications set deleted_vacancy_id=p_id,vacancy_id=null where vacancy_id=p_id;
 -- Previously quarantined photos of this vacancy become due immediately.
 if to_regclass('jobs_private.media_cleanup_queue') is not null then
  update jobs_private.media_cleanup_queue q set expires_at=now()
   where q.source_kind='vacancy' and q.mode='quarantine' and q.phase='done'
    and exists(select 1 from jobs_private.vacancy_image_removals r where r.id=q.source_id and r.vacancy_id=p_id);
 end if;
 delete from public.jobs_cms_entries where id=p_id;
 return jsonb_build_object('id',p_id,'deleted',true,'photo_count',photo_count);
end;
$$;
revoke all on function public.jobs_cms_delete_vacancy(uuid,integer) from public,anon,authenticated,service_role;
grant execute on function public.jobs_cms_delete_vacancy(uuid,integer) to authenticated;

create or replace function public.jobs_vacancy_image_claim_detached(p_vacancy_id uuid,p_preferred_ids uuid[] default '{}')
returns setof jsonb language plpgsql security definer set search_path='' as $$
declare draft jsonb;
begin
 if not coalesce(jobs_private.can_edit(),false) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 if coalesce(cardinality(p_preferred_ids),0)>8 then raise exception 'jobs.vacancy_image_invalid' using errcode='23514'; end if;
 select data into draft from public.jobs_cms_entries where id=p_vacancy_id and kind='vacancy' for update;
 if not found then
  if not jobs_private.can_manage_staff() or not exists(select 1 from jobs_private.deleted_vacancies where id=p_vacancy_id) then
    raise exception 'jobs.forbidden' using errcode='42501';
  end if;
 end if;
 return query with due as (
   select i.id from jobs_private.vacancy_images i
    where (i.vacancy_id=p_vacancy_id or i.deleted_vacancy_id=p_vacancy_id) and i.state='discarding' and i.delete_kind='forget'
      and i.delete_until<=clock_timestamp() and (i.upload_until is null or i.upload_until<=now())
      and not jobs_private.vacancy_gallery_has(draft,i.id)
      and not exists(select 1 from public.jobs_public_content p where p.id=p_vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id))
    order by (i.id=any(coalesce(p_preferred_ids,'{}'))) desc,i.created_at,i.id limit 8 for update skip locked
 ), claimed as (
  update jobs_private.vacancy_images i set delete_token=gen_random_uuid(),delete_until=clock_timestamp()+interval '15 minutes'
   where i.id in(select id from due) returning i as image
 ) select jobs_private.vacancy_image_locator(c.image)||jsonb_build_object('claim_token',(c.image).delete_token,'delete_kind',(c.image).delete_kind) from claimed c;
end;
$$;
revoke all on function public.jobs_vacancy_image_claim_detached(uuid,uuid[]) from public,anon,authenticated,service_role;
grant execute on function public.jobs_vacancy_image_claim_detached(uuid,uuid[]) to authenticated;

create or replace function public.jobs_vacancy_image_cleanup_finish_managed(p_image_id uuid,p_claim_token uuid,p_provider text,p_bucket text,p_key text)
returns boolean language sql security definer set search_path='' as $$
 with removed as (
  delete from jobs_private.vacancy_images i where i.id=p_image_id and i.state='discarding'
   and i.delete_token=p_claim_token and i.storage_provider=p_provider and i.storage_bucket=p_bucket and i.id::text=p_key
   and public.jobs_vacancy_image_cleanup_allowed(p_image_id,p_claim_token)
   and (i.storage_provider='r2' or not exists(select 1 from storage.objects o where o.bucket_id=i.storage_bucket and o.name=i.id::text))
  returning i.*
 ), receipt as (
  insert into jobs_private.vacancy_image_removals(id,vacancy_id,provider,bucket,object_key,size_bytes,etag,uploaded_by,upload_request_id,claim_token,kind)
  select id,coalesce(vacancy_id,deleted_vacancy_id),storage_provider,storage_bucket,id::text,size_bytes,storage_etag,uploaded_by,upload_request_id,delete_token,delete_kind from removed
  returning 1
 ) select exists(select 1 from receipt) or exists(select 1 from jobs_private.vacancy_image_removals r
   where r.id=p_image_id and r.claim_token=p_claim_token and r.provider=p_provider and r.bucket=p_bucket and r.object_key=p_key);
$$;

-- A failed earlier quarantine could have copied an object before the
-- explicit vacancy deletion. Expire that copy once its source is removed.
create function jobs_private.expire_deleted_vacancy_copy() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if new.kind='forget' and exists(select 1 from jobs_private.deleted_vacancies where id=new.vacancy_id)
   and to_regclass('jobs_private.media_cleanup_queue') is not null then
  update jobs_private.media_cleanup_queue set phase='done',finished_at=now(),expires_at=now(),lease_until=now()
   where source_kind='vacancy' and source_id=new.id and mode='quarantine' and phase in ('claimed','copied','done');
 end if;
 return null;
end;
$$;
revoke all on function jobs_private.expire_deleted_vacancy_copy() from public,anon,authenticated,service_role;
create trigger jobs_expire_deleted_vacancy_copy after insert on jobs_private.vacancy_image_removals
 for each row execute function jobs_private.expire_deleted_vacancy_copy();

notify pgrst,'reload schema';
commit;

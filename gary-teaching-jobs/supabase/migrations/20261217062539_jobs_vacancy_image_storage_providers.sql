-- Review and validate in an isolated environment before deployment.
begin;

alter table jobs_private.vacancy_images
 add column storage_provider text not null default 'supabase',
 add column storage_bucket text not null default 'jobs-vacancy-images',
 add column storage_object_id uuid,
 add column storage_version text,
 add column storage_etag text,
 add column delete_token uuid,
 add column delete_until timestamptz,
 add column delete_kind text,
 add constraint jobs_vacancy_image_locator_check check (
  (storage_provider='supabase' and storage_bucket='jobs-vacancy-images') or
  (storage_provider='r2' and storage_bucket ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$')
 ),
 add constraint jobs_vacancy_image_delete_claim_check check (
  (delete_token is null and delete_until is null and delete_kind is null) or
  (state='discarding' and delete_token is not null and delete_until is not null and
   delete_kind is not null and delete_kind in ('cleanup','forget'))
 );

-- A key is the image UUID. Choose the provider at reservation time, under
-- operator-owned configuration. Existing reservations and old clients use the
-- Supabase default. Rollback of new upload selection never relabels old files.
create table jobs_private.vacancy_image_storage_settings(
 singleton boolean primary key default true check(singleton),
 provider text not null default 'supabase',
 bucket text not null default 'jobs-vacancy-images',
 check ((provider='supabase' and bucket='jobs-vacancy-images') or
        (provider='r2' and bucket ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'))
);
insert into jobs_private.vacancy_image_storage_settings(singleton) values(true);
alter table jobs_private.vacancy_image_storage_settings enable row level security;
revoke all on jobs_private.vacancy_image_storage_settings from public,anon,authenticated,service_role;

create function jobs_private.protect_vacancy_image_locator() returns trigger
language plpgsql set search_path='' as $$
begin
 if new.id is distinct from old.id or new.storage_provider is distinct from old.storage_provider
    or new.storage_bucket is distinct from old.storage_bucket then
  raise exception 'jobs.vacancy_image_locator_immutable' using errcode='23514';
 end if;
 return new;
end;$$;
create trigger jobs_protect_vacancy_image_locator before update of id,storage_provider,storage_bucket
 on jobs_private.vacancy_images for each row execute function jobs_private.protect_vacancy_image_locator();

create function jobs_private.vacancy_image_locator(i jobs_private.vacancy_images)
returns jsonb language sql immutable set search_path='' as $$
 select jsonb_build_object('id',i.id,'provider',i.storage_provider,'bucket',i.storage_bucket,'key',i.id::text,
  'mime_type',i.mime_type,'size_bytes',i.size_bytes,'object_id',i.storage_object_id,
  'version',i.storage_version,'etag',i.storage_etag);
$$;

-- Both reservation entry points retain the original caller/role, draft and
-- hourly rate-limit checks. The authenticated caller cannot supply a provider.
create function jobs_private.reserve_vacancy_image_for_storage(p_vacancy_id uuid,p_mime text,p_bytes integer,p_width integer,p_height integer,p_provider text,p_bucket text)
returns uuid language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); image_id uuid;
begin
 if not jobs_private.can_edit() then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 if not exists(select 1 from public.jobs_cms_entries where id=p_vacancy_id and kind='vacancy') then
  raise exception 'jobs.vacancy_image_draft_required' using errcode='P0002';
 end if;
 perform pg_advisory_xact_lock(hashtextextended(actor::text,918));
 if (select count(*) from jobs_private.vacancy_images where uploaded_by=actor and created_at>now()-interval '1 hour')>=30 then
  raise exception 'jobs.vacancy_image_limit' using errcode='P0001';
 end if;
 insert into jobs_private.vacancy_images(vacancy_id,uploaded_by,mime_type,size_bytes,width,height,storage_provider,storage_bucket)
 values(p_vacancy_id,actor,p_mime,p_bytes,p_width,p_height,p_provider,p_bucket) returning id into image_id;
 return image_id;
end;$$;

create or replace function jobs_private.reserve_vacancy_image(p_vacancy_id uuid,p_mime text,p_bytes integer,p_width integer,p_height integer)
returns uuid language sql security definer set search_path='' as $$
 select jobs_private.reserve_vacancy_image_for_storage(p_vacancy_id,p_mime,p_bytes,p_width,p_height,'supabase','jobs-vacancy-images');
$$;

create function public.jobs_vacancy_image_reserve_managed(p_vacancy_id uuid,p_mime text,p_bytes integer,p_width integer,p_height integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare settings jobs_private.vacancy_image_storage_settings; image_id uuid; result jsonb;
begin
 select * into strict settings from jobs_private.vacancy_image_storage_settings where singleton;
 image_id:=jobs_private.reserve_vacancy_image_for_storage(p_vacancy_id,p_mime,p_bytes,p_width,p_height,settings.provider,settings.bucket);
 select jobs_private.vacancy_image_locator(i) into strict result from jobs_private.vacancy_images i where i.id=image_id;
 return result;
end;$$;

-- The service-only finalizer attests the exact reserved object and compares the
-- observed metadata. Supabase retains its catalogue check. R2's ETag is opaque
-- identity evidence from the server's verified provider request.
create function public.jobs_vacancy_image_ready_managed(p_image_id uuid,p_provider text,p_bucket text,p_key text,
 p_mime text,p_bytes integer,p_object_id uuid,p_version text,p_etag text)
returns boolean language sql security definer set search_path='' as $$
 with verified as (
  update jobs_private.vacancy_images i set state='ready',storage_object_id=p_object_id,
   storage_version=p_version,storage_etag=p_etag
  where i.id=p_image_id and i.state='pending' and i.vacancy_id is not null
   and i.id::text=p_key and i.storage_provider=p_provider and i.storage_bucket=p_bucket
   and i.mime_type=p_mime and i.size_bytes=p_bytes
   and (p_version is null or char_length(p_version) between 1 and 512)
   and (p_etag is null or char_length(p_etag) between 1 and 512)
   and exists(select 1 from jobs_private.staff_members s join auth.users u on u.id=s.user_id
    where s.user_id=i.uploaded_by and s.active and s.role in ('editor','publisher','admin')
     and u.email_confirmed_at is not null and u.deleted_at is null and not coalesce(u.is_anonymous,false)
     and (u.banned_until is null or u.banned_until<=now()))
   and ((i.storage_provider='r2' and p_object_id is null and p_etag is not null) or
        (i.storage_provider='supabase' and exists(select 1 from storage.objects o
          where o.bucket_id=i.storage_bucket and o.name=i.id::text and o.id=p_object_id)))
  returning 1
 ) select exists(select 1 from verified);
$$;

-- Older deployed functions can finalize Supabase objects only.
create or replace function public.jobs_vacancy_image_ready(p_image_id uuid)
returns boolean language sql security definer set search_path='' as $$
 with verified as (
  update jobs_private.vacancy_images i set state='ready'
  where i.id=p_image_id and i.storage_provider='supabase' and i.state='pending' and i.vacancy_id is not null
   and exists(select 1 from jobs_private.staff_members s join auth.users u on u.id=s.user_id
    where s.user_id=i.uploaded_by and s.active and s.role in ('editor','publisher','admin')
     and u.email_confirmed_at is not null and u.deleted_at is null and not coalesce(u.is_anonymous,false)
     and (u.banned_until is null or u.banned_until<=now()))
   and exists(select 1 from storage.objects o where o.bucket_id='jobs-vacancy-images' and o.name=i.id::text)
  returning 1
 ) select exists(select 1 from verified);
$$;

-- Publication state remains the authority for the stable public image URL.
create function public.jobs_vacancy_image_published_reference(p_image_id uuid)
returns jsonb language sql stable security definer set search_path='' as $$
 select jobs_private.vacancy_image_locator(i) from jobs_private.vacancy_images i
 join public.jobs_public_content p on p.id=i.vacancy_id
 where i.id=p_image_id and i.state='ready' and p.kind='vacancy'
  and (p.expires_on is null or p.expires_on>=current_date)
  and jobs_private.vacancy_gallery_has(p.data,i.id);
$$;

create or replace function public.jobs_vacancy_image_published_mime(p_image_id uuid)
returns text language sql stable security definer set search_path='' as $$
 select case when location->>'provider'='supabase' then location->>'mime_type' end
 from (select public.jobs_vacancy_image_published_reference(p_image_id) location) stored;
$$;

create function public.jobs_vacancy_image_preview_reference(p_image_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if not jobs_private.can_edit() then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 select jobs_private.vacancy_image_locator(i) into result from jobs_private.vacancy_images i
 where i.id=p_image_id and i.state='ready' and i.vacancy_id is not null;
 return result;
end;$$;

-- Keep the existing Storage RLS guard for legacy previews, scoped to files
-- that are actually stored in Supabase.
create or replace function jobs_private.can_preview_vacancy_image(p_path text)
returns boolean language sql stable security definer set search_path='' as $$
 select jobs_private.can_edit() and exists(select 1 from jobs_private.vacancy_images
  where id=case when p_path ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then p_path::uuid end
   and storage_provider='supabase' and state='ready' and vacancy_id is not null);
$$;

-- Claims block publication/restore while physical deletion is in progress.
-- Fifteen-minute leases allow an interrupted Edge execution to be reconciled.
create function jobs_private.claim_vacancy_image_forget(p_image_id uuid,p_managed boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare image jobs_private.vacancy_images; draft jsonb; live jsonb;
begin
 if not jobs_private.can_manage_admins() then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 select * into image from jobs_private.vacancy_images
 where id=p_image_id and state in ('ready','discarding') and vacancy_id is not null for update;
 if not found or (not p_managed and (image.storage_provider<>'supabase' or image.delete_token is not null)) then
  raise exception 'jobs.vacancy_image_invalid' using errcode='23514';
 end if;
 if p_managed and image.delete_until>now() then raise exception 'jobs.vacancy_image_delete_busy' using errcode='PT409'; end if;
 select data into draft from public.jobs_cms_entries where id=image.vacancy_id and kind='vacancy';
 if not found then raise exception 'jobs.vacancy_image_invalid' using errcode='23514'; end if;
 select data into live from public.jobs_public_content where id=image.vacancy_id and kind='vacancy';
 if jobs_private.vacancy_gallery_has(draft,p_image_id) or jobs_private.vacancy_gallery_has(live,p_image_id) then
  raise exception 'jobs.vacancy_image_in_use' using errcode='23514';
 end if;
 if p_managed then
  update jobs_private.vacancy_images set state='discarding',delete_token=gen_random_uuid(),
   delete_until=clock_timestamp()+interval '15 minutes',delete_kind='forget'
   where id=p_image_id returning * into image;
 else
  update jobs_private.vacancy_images set state='discarding' where id=p_image_id returning * into image;
 end if;
 return jobs_private.vacancy_image_locator(image)||jsonb_build_object('claim_token',image.delete_token);
end;$$;

create or replace function jobs_private.forget_vacancy_image(p_image_id uuid)
returns uuid language sql security definer set search_path='' as $$
 select (jobs_private.claim_vacancy_image_forget(p_image_id,false)->>'id')::uuid;
$$;

create function public.jobs_vacancy_image_forget_managed(p_image_id uuid)
returns jsonb language sql security definer set search_path='' as $$
 select jobs_private.claim_vacancy_image_forget(p_image_id,true);
$$;

create function public.jobs_vacancy_image_cleanup_claim_managed()
returns setof jsonb language sql security definer set search_path='' as $$
 with candidates as (
  select i.id from jobs_private.vacancy_images i
  where (i.attached_at is null or i.vacancy_id is null) and i.created_at<now()-interval '1 day'
   and (i.delete_until is null or i.delete_until<=now())
   and not exists(select 1 from public.jobs_cms_entries d where d.id=i.vacancy_id and jobs_private.vacancy_gallery_has(d.data,i.id))
   and not exists(select 1 from public.jobs_public_content p where p.id=i.vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id))
  order by i.created_at,i.id limit 50 for update skip locked
 ), claimed as (
  update jobs_private.vacancy_images i set state='discarding',delete_token=gen_random_uuid(),
   delete_until=clock_timestamp()+interval '15 minutes',delete_kind=coalesce(i.delete_kind,'cleanup')
  where i.id in(select id from candidates) returning i as image
 ) select jobs_private.vacancy_image_locator(c.image)||jsonb_build_object('claim_token',(c.image).delete_token) from claimed c;
$$;

create function public.jobs_vacancy_image_cleanup_finish_managed(p_image_id uuid,p_claim_token uuid,p_provider text,p_bucket text,p_key text)
returns boolean language sql security definer set search_path='' as $$
 with removed as (
  delete from jobs_private.vacancy_images i where i.id=p_image_id and i.state='discarding'
   and i.delete_token=p_claim_token and i.storage_provider=p_provider and i.storage_bucket=p_bucket and i.id::text=p_key
   and not exists(select 1 from public.jobs_cms_entries d where d.id=i.vacancy_id and jobs_private.vacancy_gallery_has(d.data,i.id))
   and not exists(select 1 from public.jobs_public_content p where p.id=i.vacancy_id and jobs_private.vacancy_gallery_has(p.data,i.id))
   and (i.storage_provider='r2' or not exists(select 1 from storage.objects o where o.bucket_id=i.storage_bucket and o.name=i.id::text))
  returning 1
 ) select exists(select 1 from removed) or (
  p_claim_token is not null and p_image_id::text=p_key
  and not exists(select 1 from jobs_private.vacancy_images i where i.id=p_image_id)
  and ((p_provider='r2' and p_bucket ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$') or
       (p_provider='supabase' and p_bucket='jobs-vacancy-images'
        and not exists(select 1 from storage.objects o where o.bucket_id=p_bucket and o.name=p_key)))
 );
$$;

create function public.jobs_vacancy_image_cleanup_retry_managed(p_image_id uuid,p_claim_token uuid)
returns void language sql security definer set search_path='' as $$
 update jobs_private.vacancy_images set delete_until=clock_timestamp()
 where id=p_image_id and state='discarding' and delete_token=p_claim_token;
$$;

-- Existing workers know only Supabase paths. They cannot claim, settle or
-- release a managed deletion, even if its most recent lease has expired.
create or replace function public.jobs_vacancy_image_cleanup_claim()
returns setof uuid language sql security definer set search_path='' as $$
 update jobs_private.vacancy_images i set state='discarding'
 where i.id in(select id from jobs_private.vacancy_images
  where storage_provider='supabase' and delete_token is null
   and (attached_at is null or vacancy_id is null) and created_at<now()-interval '1 day'
  order by created_at,id limit 50 for update skip locked) returning i.id;
$$;
create or replace function public.jobs_vacancy_image_cleanup_finish(p_image_ids uuid[])
returns void language sql security definer set search_path='' as $$
 delete from jobs_private.vacancy_images i where i.storage_provider='supabase' and i.delete_token is null
  and i.state='discarding' and i.id=any(p_image_ids)
  and not exists(select 1 from storage.objects o where o.bucket_id='jobs-vacancy-images' and o.name=i.id::text);
$$;
create or replace function public.jobs_vacancy_image_release(p_image_id uuid)
returns void language sql security definer set search_path='' as $$
 update jobs_private.vacancy_images set state='ready' where id=p_image_id and state='discarding'
  and storage_provider='supabase' and delete_token is null;
$$;

-- Keep an interrupted owner-confirmed removal visible for retry. It stays
-- unavailable for restore while its physical outcome is uncertain.
create function jobs_private.removed_vacancy_images(p_vacancy_id uuid,p_managed boolean)
returns table(id uuid,width integer,height integer,alt_en text,alt_vi text,published boolean,deleting boolean)
language sql stable security definer set search_path='' as $$
 select i.id,i.width,i.height,coalesce(caption.alt_en,''),coalesce(caption.alt_vi,''),
  coalesce(jobs_private.vacancy_gallery_has(live.data,i.id),false),i.state='discarding'
 from jobs_private.vacancy_images i
 join public.jobs_cms_entries draft on draft.id=i.vacancy_id and draft.kind='vacancy'
 left join public.jobs_public_content live on live.id=i.vacancy_id and live.kind='vacancy'
 left join lateral (
  select item->>'alt_en' as alt_en,item->>'alt_vi' as alt_vi from public.jobs_cms_revisions rev
  cross join lateral jsonb_array_elements(case
   when jsonb_typeof(rev.snapshot->'data'->'vacancy_images')='array' then rev.snapshot->'data'->'vacancy_images'
   when jsonb_typeof(rev.snapshot->'data'->'vacancy_image')='object' then jsonb_build_array(rev.snapshot->'data'->'vacancy_image')
   else '[]'::jsonb end) item
  where rev.entry_id=i.vacancy_id and item->>'id'=i.id::text order by rev.version desc limit 1
 ) caption on true
 where jobs_private.can_edit() and i.vacancy_id=p_vacancy_id
  and (i.state='ready' or (p_managed and i.state='discarding' and i.delete_kind='forget'))
  and not jobs_private.vacancy_gallery_has(draft.data,i.id)
 order by i.created_at,i.id;
$$;

create or replace function public.jobs_vacancy_removed_images(p_vacancy_id uuid)
returns table(id uuid,width integer,height integer,alt_en text,alt_vi text,published boolean)
language sql stable security definer set search_path='' as $$
 select i.id,i.width,i.height,i.alt_en,i.alt_vi,i.published from jobs_private.removed_vacancy_images(p_vacancy_id,false) i;
$$;
create function public.jobs_vacancy_removed_images_managed(p_vacancy_id uuid)
returns table(id uuid,width integer,height integer,alt_en text,alt_vi text,published boolean,deleting boolean)
language sql stable security definer set search_path='' as $$
 select * from jobs_private.removed_vacancy_images(p_vacancy_id,true);
$$;

revoke all on function jobs_private.protect_vacancy_image_locator(),
 jobs_private.vacancy_image_locator(jobs_private.vacancy_images),
 jobs_private.reserve_vacancy_image_for_storage(uuid,text,integer,integer,integer,text,text),
 jobs_private.claim_vacancy_image_forget(uuid,boolean),jobs_private.removed_vacancy_images(uuid,boolean)
 from public,anon,authenticated,service_role;
revoke all on function public.jobs_vacancy_image_reserve_managed(uuid,text,integer,integer,integer),
 public.jobs_vacancy_image_preview_reference(uuid),public.jobs_vacancy_image_forget_managed(uuid),
 public.jobs_vacancy_removed_images_managed(uuid),
 public.jobs_vacancy_image_ready_managed(uuid,text,text,text,text,integer,uuid,text,text),
 public.jobs_vacancy_image_published_reference(uuid),public.jobs_vacancy_image_cleanup_claim_managed(),
 public.jobs_vacancy_image_cleanup_finish_managed(uuid,uuid,text,text,text),
 public.jobs_vacancy_image_cleanup_retry_managed(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.jobs_vacancy_image_reserve_managed(uuid,text,integer,integer,integer),
 public.jobs_vacancy_image_preview_reference(uuid),public.jobs_vacancy_image_forget_managed(uuid),
 public.jobs_vacancy_removed_images_managed(uuid) to authenticated;
grant execute on function public.jobs_vacancy_image_ready_managed(uuid,text,text,text,text,integer,uuid,text,text),
 public.jobs_vacancy_image_published_reference(uuid),public.jobs_vacancy_image_cleanup_claim_managed(),
 public.jobs_vacancy_image_cleanup_finish_managed(uuid,uuid,text,text,text),
 public.jobs_vacancy_image_cleanup_retry_managed(uuid,uuid) to service_role;

notify pgrst,'reload schema';
commit;

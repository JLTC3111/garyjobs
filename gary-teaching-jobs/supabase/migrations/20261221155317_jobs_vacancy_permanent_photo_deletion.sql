begin;

-- Only start physical deletion once an attached image has been removed
-- from both the current draft and the current published vacancy. The existing
-- managed deletion claim, provider identity check and receipt remain in use.
create function jobs_private.queue_detached_vacancy_photos()
returns trigger language plpgsql security definer set search_path='' as $$
begin
 if old.kind is distinct from 'vacancy' then return null; end if;
 update jobs_private.vacancy_images i
 set state='discarding',delete_kind='forget',delete_token=gen_random_uuid(),delete_until=clock_timestamp()
 where i.vacancy_id=old.id and i.state='ready'
   and jobs_private.vacancy_gallery_has(old.data,i.id)
   and not exists(select 1 from public.jobs_cms_entries d where d.id=old.id and jobs_private.vacancy_gallery_has(d.data,i.id))
   and not exists(select 1 from public.jobs_public_content p where p.id=old.id and jobs_private.vacancy_gallery_has(p.data,i.id));
 return null;
end;
$$;
revoke all on function jobs_private.queue_detached_vacancy_photos() from public,anon,authenticated,service_role;

create trigger jobs_queue_deleted_draft_photos after update of data on public.jobs_cms_entries
 for each row execute function jobs_private.queue_detached_vacancy_photos();
create trigger jobs_queue_deleted_published_photos after update of data or delete on public.jobs_public_content
 for each row execute function jobs_private.queue_detached_vacancy_photos();

-- The publication boundary permits only an authorized, exact photo-only
-- subtraction from an existing vacancy snapshot. Draft text, ordering of the
-- retained photos, captions, crops and all other live fields stay unchanged.
create function jobs_private.is_vacancy_gallery_removal(p_old jsonb,p_new jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare old_gallery jsonb; new_gallery jsonb; expected jsonb;
begin
 if (p_old-array['vacancy_image','vacancy_images']) is distinct from (p_new-array['vacancy_image','vacancy_images']) then return false; end if;
 old_gallery:=case when jsonb_typeof(p_old->'vacancy_images')='array' then p_old->'vacancy_images'
   when jsonb_typeof(p_old->'vacancy_image')='object' then jsonb_build_array(p_old->'vacancy_image'||jsonb_build_object('cover',true)) else '[]'::jsonb end;
 new_gallery:=case when jsonb_typeof(p_new->'vacancy_images')='array' then p_new->'vacancy_images' else '[]'::jsonb end;
 if jsonb_array_length(new_gallery)>=jsonb_array_length(old_gallery) then return false; end if;
 select coalesce(jsonb_agg(item order by ordinal),'[]') into expected
 from jsonb_array_elements(old_gallery) with ordinality as gallery(item,ordinal)
 where exists(select 1 from jsonb_array_elements(new_gallery) as retained where retained->>'id'=item->>'id');
 if jsonb_array_length(expected)>0 and not exists(select 1 from jsonb_array_elements(expected) item where item->'cover'='true'::jsonb) then
  expected:=jsonb_set(expected,'{0,cover}','true'::jsonb);
 end if;
 return new_gallery=expected;
end;
$$;
revoke all on function jobs_private.is_vacancy_gallery_removal(jsonb,jsonb) from public,anon,authenticated,service_role;

create or replace function jobs_private.require_published_content() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
 if tg_op='UPDATE' then
  if new.expires_on<=old.expires_on and (to_jsonb(new)-'expires_on')=(to_jsonb(old)-'expires_on') then return new; end if;
  if old.kind='vacancy' and coalesce(jobs_private.can_publish(),false)
    and (to_jsonb(new)-array['data','updated_at'])=(to_jsonb(old)-array['data','updated_at'])
    and new.updated_at>=old.updated_at
    and jobs_private.is_vacancy_gallery_removal(old.data,new.data)
    and not exists(select 1 from jobs_private.vacancy_images i join public.jobs_cms_entries d on d.id=i.vacancy_id
      where i.vacancy_id=old.id and jobs_private.vacancy_gallery_has(old.data,i.id)
       and not jobs_private.vacancy_gallery_has(new.data,i.id) and jobs_private.vacancy_gallery_has(d.data,i.id)) then return new; end if;
 end if;
 if not exists(select 1 from public.jobs_cms_entries e where e.id=new.id and e.status='published'
    and to_jsonb(e) @> (to_jsonb(new)-array['data','expires_on']) and e.data=new.data
    and (new.kind<>'vacancy' or new.expires_on=(e.data->>'closes_on')::date)) then
  raise exception 'jobs.published_snapshot_required' using errcode='23514';
 end if;
 return new;
end;
$$;

-- Saving an explicit gallery deletion and detaching the same photos from
-- the live gallery is one transaction. Other published fields stay intact.
create function public.jobs_cms_save_delete_vacancy_photos(p_record jsonb,p_expected_version integer,p_image_ids uuid[])
returns public.jobs_cms_entries language plpgsql security definer set search_path='' as $$
declare current_entry public.jobs_cms_entries; saved public.jobs_cms_entries; live jsonb; remaining jsonb;
begin
 if not coalesce(jobs_private.can_edit(),false) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 if coalesce(cardinality(p_image_ids),0) not between 1 and 8 then raise exception 'jobs.vacancy_image_invalid' using errcode='23514'; end if;
 select * into current_entry from public.jobs_cms_entries where id=(p_record->>'id')::uuid and kind='vacancy' for update;
 if not found then raise exception 'jobs.not_found' using errcode='P0002'; end if;
 if current_entry.version is distinct from p_expected_version then raise exception 'jobs.version_conflict' using errcode='PT409'; end if;
 if exists(select 1 from unnest(p_image_ids) as photo(id) where id is null
    or not jobs_private.vacancy_gallery_has(current_entry.data,id)
    or jobs_private.vacancy_gallery_has(p_record->'data',id)) then
   raise exception 'jobs.vacancy_image_invalid' using errcode='23514';
 end if;
 select data into live from public.jobs_public_content where id=current_entry.id and kind='vacancy' for update;
 if exists(select 1 from unnest(p_image_ids) as photo(id) where jobs_private.vacancy_gallery_has(live,id))
   and not coalesce(jobs_private.can_publish(),false) then raise exception 'jobs.vacancy_photo_publisher_required' using errcode='42501'; end if;
 saved:=jobs_private.save_content(p_record,p_expected_version);
 if exists(select 1 from unnest(p_image_ids) as photo(id) where jobs_private.vacancy_gallery_has(live,id)) then
   select coalesce(jsonb_agg(item order by ordinal),'[]') into remaining
   from jsonb_array_elements(case when jsonb_typeof(live->'vacancy_images')='array' then live->'vacancy_images'
      when jsonb_typeof(live->'vacancy_image')='object' then jsonb_build_array(live->'vacancy_image'||jsonb_build_object('cover',true))
      else '[]'::jsonb end) with ordinality as gallery(item,ordinal)
   where not ((item->>'id')::uuid=any(p_image_ids));
   update public.jobs_public_content set data=(live-'vacancy_image'-'vacancy_images')||
     case when jsonb_array_length(remaining)>0 then jsonb_build_object('vacancy_images',remaining) else '{}'::jsonb end,
     updated_at=clock_timestamp() where id=current_entry.id;
 end if;
 return saved;
end;
$$;
revoke all on function public.jobs_cms_save_delete_vacancy_photos(jsonb,integer,uuid[]) from public,anon,authenticated,service_role;
grant execute on function public.jobs_cms_save_delete_vacancy_photos(jsonb,integer,uuid[]) to authenticated;

-- Editors can process only existing permanent-deletion intents for a vacancy.
-- The protected Owner's global cleanup authorization remains independent.
create function public.jobs_vacancy_image_claim_detached(p_vacancy_id uuid,p_preferred_ids uuid[] default '{}')
returns setof jsonb language plpgsql security definer set search_path='' as $$
declare draft jsonb;
begin
 if not coalesce(jobs_private.can_edit(),false) then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 if coalesce(cardinality(p_preferred_ids),0)>8 then raise exception 'jobs.vacancy_image_invalid' using errcode='23514'; end if;
 select data into draft from public.jobs_cms_entries where id=p_vacancy_id and kind='vacancy' for update;
 if not found then raise exception 'jobs.vacancy_image_invalid' using errcode='23514'; end if;
 return query with due as (
   select i.id from jobs_private.vacancy_images i
    where i.vacancy_id=p_vacancy_id and i.state='discarding' and i.delete_kind='forget'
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

-- Content revision restoration never reattaches a photo that has already
-- been detached from both current versions or is being permanently deleted.
create or replace function jobs_private.restore_content(p_id uuid,p_revision_id uuid,p_expected_version integer)
returns public.jobs_cms_entries language plpgsql security definer set search_path='' as $$
declare snap jsonb; draft jsonb; live jsonb; gallery jsonb; remaining jsonb;
begin
 if not jobs_private.can_edit() then raise exception 'jobs.forbidden' using errcode='42501'; end if;
 select snapshot into snap from public.jobs_cms_revisions where id=p_revision_id and entry_id=p_id;
 if not found then raise exception 'jobs.not_found' using errcode='P0002'; end if;
 if snap->>'kind'='vacancy' then
  select data into draft from public.jobs_cms_entries where id=p_id for update;
  select data into live from public.jobs_public_content where id=p_id;
  gallery:=case when jsonb_typeof(snap->'data'->'vacancy_images')='array' then snap->'data'->'vacancy_images'
    when jsonb_typeof(snap->'data'->'vacancy_image')='object' then jsonb_build_array((snap->'data'->'vacancy_image')||jsonb_build_object('cover',true)) else '[]'::jsonb end;
  select coalesce(jsonb_agg(item order by ordinal),'[]') into remaining from jsonb_array_elements(gallery) with ordinality as photos(item,ordinal)
   where exists(select 1 from jobs_private.vacancy_images i where i.id::text=item->>'id' and i.vacancy_id=p_id and i.state='ready'
    and (jobs_private.vacancy_gallery_has(draft,i.id) or jobs_private.vacancy_gallery_has(live,i.id)));
  snap:=jsonb_set(snap,'{data}',((snap->'data')-array['vacancy_image','vacancy_images'])||
    case when jsonb_array_length(remaining)>0 then jsonb_build_object('vacancy_images',remaining) else '{}'::jsonb end);
 end if;
 return jobs_private.save_content(snap,p_expected_version);
end;
$$;

notify pgrst,'reload schema';
commit;

-- Moves Teaching Jobs' vacancy photos from Supabase Storage to R2, and sends new photos there.
-- Run in production on 26 December 2026. See "Moving the existing photos to R2" in
-- docs/jobs-cms-and-recruitment.md.
--
-- Before running it again, copy the files to garyjobs-r2-vacancy-images and wait until the hourly
-- check lists them. Only listed photos with the right size and checksum are moved. The list does
-- not prove that the photo function can read R2, because the Storage & Media Management page fills
-- the same list with another key, so read the function's own answer as the guide shows.
-- The originals stay in Supabase: undo-move-vacancy-photos-to-r2.sql uses them.
begin;

lock table jobs_private.vacancy_images in share row exclusive mode;

create temporary table confirmed_photos on commit drop as
select i.id, copy.etag
from jobs_private.vacancy_images i
join storage.objects original on original.bucket_id = i.storage_bucket and original.name = i.id::text
join jobs_private.vacancy_r2_inventory copy
  on copy.bucket = 'garyjobs-r2-vacancy-images' and copy.object_key = i.id::text
where i.storage_provider = 'supabase' and i.state = 'ready' and copy.missing_at is null
  and copy.size_bytes = i.size_bytes
  and btrim(copy.etag, '"') = btrim(original.metadata->>'eTag', '"');

do $$
begin
  if exists (select 1 from jobs_private.vacancy_r2_scans
    where bucket = 'garyjobs-r2-vacancy-images' and failure_code is not null) then
    raise exception 'The last check could not read the photos in R2. Nothing was changed.';
  end if;
  if not exists (select 1 from confirmed_photos) then
    raise exception 'The hourly check has not confirmed any copied photo in R2. Nothing was changed.';
  end if;
end $$;

-- The storage location of a photo is normally fixed. This move is the one exception.
alter table jobs_private.vacancy_images disable trigger jobs_protect_vacancy_image_locator;
update jobs_private.vacancy_images i
set storage_provider = 'r2', storage_bucket = 'garyjobs-r2-vacancy-images',
  storage_object_id = null, storage_version = null, storage_etag = c.etag, storage_ready_at = now()
from confirmed_photos c where c.id = i.id;
alter table jobs_private.vacancy_images enable trigger jobs_protect_vacancy_image_locator;

update jobs_private.vacancy_image_storage_settings
set provider = 'r2', bucket = 'garyjobs-r2-vacancy-images' where singleton;

commit;

select storage_provider, count(*) as photos from jobs_private.vacancy_images group by storage_provider;

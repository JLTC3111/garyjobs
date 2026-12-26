-- Points Teaching Jobs' vacancy photos back to their originals in Supabase Storage, and sends
-- new photos there again. Photos uploaded straight to R2 have no original and stay in R2.
begin;

lock table jobs_private.vacancy_images in share row exclusive mode;

alter table jobs_private.vacancy_images disable trigger jobs_protect_vacancy_image_locator;
update jobs_private.vacancy_images i
set storage_provider = 'supabase', storage_bucket = 'jobs-vacancy-images',
  storage_object_id = null, storage_version = null, storage_etag = null
from storage.objects original
where original.bucket_id = 'jobs-vacancy-images' and original.name = i.id::text
  and i.storage_provider = 'r2' and i.state = 'ready'
  and (original.metadata->>'size')::bigint = i.size_bytes;
alter table jobs_private.vacancy_images enable trigger jobs_protect_vacancy_image_locator;

update jobs_private.vacancy_image_storage_settings
set provider = 'supabase', bucket = 'jobs-vacancy-images' where singleton;

commit;

select storage_provider, count(*) as photos from jobs_private.vacancy_images group by storage_provider;

import {jobsConfig} from './jobs-config.js';

export async function jobsMediaConfig(db){
  const {data,error}=await db.rpc('jobs_media_r2_config');
  if(['PGRST202','42883'].includes(error?.code))return {cms:false,avatar:false};
  if(error)throw error;
  return {cms:data?.cms===true,avatar:data?.avatar===true};
}
export async function jobsMediaRequest(db,body,options={}){
  const {data,error}=await db.functions.invoke('jobs-media',{body,...options});
  if(error)throw error;
  return data;
}
export const cmsMediaUrl=id=>jobsConfig.supabaseUrl+'/functions/v1/jobs-media?image='+encodeURIComponent(id);
export async function uploadJobsCmsMedia(db,file,body,metadata){
  const headers={'Content-Type':body.type,'x-jobs-media-action':'cms',
    'x-jobs-file-name':encodeURIComponent(file.name),
    'x-jobs-alt-en':encodeURIComponent(String(metadata.alt_en||'').trim()),
    'x-jobs-alt-vi':encodeURIComponent(String(metadata.alt_vi||'').trim())};
  const row=await jobsMediaRequest(db,body,{method:'PUT',headers});
  if(row?.storage_provider!=='r2'||typeof row.id!=='string')throw new Error('Media upload could not be confirmed');
  return {...row,url:cmsMediaUrl(row.id)};
}

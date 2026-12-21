import {jobsMediaConfig,jobsMediaRequest} from './jobs-media-api.js';
import {managedAvatarBucket, saveProfilePhoto} from './profile-photo-editor.js';

export async function readJobsAvatar(db, userId) {
  const {data,error}=await db.from('jobs_avatar_profiles').select('*').in('user_id',[userId]);
  if(error)throw error;
  const row=data?.find(item=>item.user_id===userId);
  return row?{...row,path:row.path&&row.storage_provider==='r2'?'r2:'+row.path:row.path}:{version:null,path:null};
}

export async function downloadJobsAvatar(db, path) {
  if(path?.startsWith('r2:')){
    const data=await jobsMediaRequest(db,{action:'avatar_read',path:path.slice(3)});
    return data?.size?data.slice(0,data.size,'image/webp'):null;
  }
  const {data, error} = await db.storage.from(managedAvatarBucket('jobs')).download(path);
  return !error && data?.size ? data : null;
}

export async function saveJobsProfilePhoto(db,owner,version,body){
  const config=await jobsMediaConfig(db);
  const current=!body?await readJobsAvatar(db,owner):null;
  if(body?!config.avatar:!current?.path?.startsWith('r2:'))
    return saveProfilePhoto(db,'jobs',owner,version,body);
  const data=body?await jobsMediaRequest(db,body,{method:'PUT',headers:{'Content-Type':'image/webp','x-jobs-media-action':'avatar',
    'x-jobs-avatar-owner':owner,'x-jobs-avatar-version':version||'none'}})
    :await jobsMediaRequest(db,{action:'avatar_remove',owner,expected:version||'none'});
  if(data?.ok!==true||typeof data.version!=='string'||data.path!==(body?owner+'/'+data.version+'.webp':null))
    throw new Error('Avatar change could not be confirmed');
  return {...data,path:body?'r2:'+data.path:null};
}

export function jobsAvatarChannel(win, onChange) {
  if (typeof win.BroadcastChannel !== 'function') return null;
  const channel = new win.BroadcastChannel('gary-jobs-profile-photo');
  channel.addEventListener('message', onChange);
  return channel;
}

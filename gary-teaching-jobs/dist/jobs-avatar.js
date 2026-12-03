import {managedAvatarBucket, readAvatarReferences} from './profile-photo-editor.js';

export async function readJobsAvatar(db, userId) {
  const references = await readAvatarReferences(db, 'jobs', [userId]);
  return references.get(userId) || {version: null, path: null};
}

export async function downloadJobsAvatar(db, path) {
  const {data, error} = await db.storage.from(managedAvatarBucket('jobs')).download(path);
  return !error && data?.size ? data : null;
}

export function jobsAvatarChannel(win, onChange) {
  if (typeof win.BroadcastChannel !== 'function') return null;
  const channel = new win.BroadcastChannel('gary-jobs-profile-photo');
  channel.addEventListener('message', onChange);
  return channel;
}

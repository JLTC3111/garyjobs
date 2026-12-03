import {mountJobsAccountMenu} from './jobs-account-menu.js';
import {downloadJobsAvatar, jobsAvatarChannel, readJobsAvatar} from './jobs-avatar.js';

export function mountJobsPublicAccount(doc, auth, loadCapabilities, loadPhoto, loadAvatarReference) {
  const root = doc.getElementById('public-account');
  if (!root) return;
  const win = doc.defaultView;
  let snapshot = {loading: true}, revision = 0, checking = -1, observedUserId = null, queued, recheck = false;
  let photoKey = '', photoUrl = '', photoRequest;
  const menu = mountJobsAccountMenu(root, {
    publicHeader: true,
    async signOut() {
      const attempt = revision;
      const {error} = await withinDeadline(auth.signOut({scope: 'local'}));
      if (error) throw error;
      if (attempt === revision) signedOut();
    },
    retry: () => scheduleCheck(),
  });
  const paint = () => menu.update({...snapshot, language: doc.documentElement.lang});
  function announce() {
    const EventType = win.CustomEvent || win.Event;
    doc.dispatchEvent(new EventType('jobs:public-auth', {
      detail: {loading: !!snapshot.loading, user: snapshot.user || null, failed: !!snapshot.failed},
    }));
  }
  function show(next) { snapshot = next; paint(); announce(); }
  function releasePhoto() {
    if (photoUrl) win.URL.revokeObjectURL(photoUrl);
    photoKey = ''; photoUrl = ''; photoRequest = null;
  }
  function withinDeadline(promise) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = win.setTimeout(() => reject(new Error('Account check timed out')), 12000);
    });
    return Promise.race([promise, timeout]).finally(() => win.clearTimeout(timer));
  }
  function signedOut() {
    revision++;
    observedUserId = null;
    recheck = false;
    win.clearTimeout(queued);
    releasePhoto();
    show({});
  }
  async function verify() {
    const attempt = revision;
    if (checking === attempt) return;
    checking = attempt;
    let user;
    try {
      const result = await withinDeadline(auth.getUser());
      if (attempt !== revision) return;
      const error = result.error;
      if (['AuthSessionMissingError', 'AuthInvalidJwtError'].includes(error?.name) || [401, 403].includes(error?.status) ||
          ['session_not_found', 'user_banned', 'user_not_found', 'bad_jwt'].includes(error?.code)) {
        signedOut();
        return;
      }
      if (error) throw error;
      user = result.data?.user;
      if (!user) { signedOut(); return; }
      if (observedUserId !== user.id) {
        observedUserId = user.id;
        releasePhoto();
        show({loading: true});
      }
      let caps, failed = false;
      try { caps = await withinDeadline(loadCapabilities()); }
      catch { failed = true; }
      if (attempt !== revision) return;
      // Older capabilities responses omit the pointer. Read the same self-owned
      // row used by the profile editor in that case.
      let path = caps?.account?.avatar_path;
      if (!Object.hasOwn(caps?.account ?? {}, 'avatar_path') && loadAvatarReference) {
        try { path = (await withinDeadline(loadAvatarReference(user.id)))?.path; }
        catch { /* Profile photo storage can be unavailable independently. */ }
      }
      if (attempt !== revision) return;
      const [owner, filename, extra] = typeof path === 'string' ? path.split('/') : [];
      const key = owner === user.id && extra === undefined && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.webp$/i.test(filename) ? path : '';
      if (key !== photoKey) releasePhoto();
      show({user, caps, failed, photo: photoUrl});
      if (key && !photoUrl && !photoRequest && loadPhoto && typeof win.URL.createObjectURL === 'function') {
        photoKey = key;
        const request = photoRequest = withinDeadline(Promise.resolve().then(() => loadPhoto(key)));
        void request.then(blob => {
          if (photoRequest !== request || snapshot.user?.id !== user.id || !blob?.size) return;
          photoUrl = win.URL.createObjectURL(blob);
          snapshot = {...snapshot, photo: photoUrl};
          paint();
        }).catch(() => {}).finally(() => {
          if (photoRequest === request) photoRequest = null;
        });
      }
    } catch {
      if (attempt === revision) show({user, failed: true});
    } finally {
      if (checking === attempt) {
        checking = -1;
        if (recheck) { recheck = false; scheduleCheck(); }
      }
    }
  }
  function scheduleCheck() {
    win.clearTimeout(queued);
    // Run after Supabase releases its auth callback lock.
    queued = win.setTimeout(() => {
      if (checking === revision) recheck = true;
      else { recheck = false; void verify(); }
    }, 0);
  }
  paint();
  announce();
  doc.addEventListener('jobs:public-render', paint);
  jobsAvatarChannel(win, () => { if (observedUserId) scheduleCheck(); });
  auth.onAuthStateChange((event, session) => {
    const next = session?.user?.id || null;
    if (event === 'SIGNED_OUT' || event === 'INITIAL_SESSION' && !next) { signedOut(); return; }
    if (!next || !['INITIAL_SESSION', 'SIGNED_IN', 'TOKEN_REFRESHED', 'USER_UPDATED'].includes(event)) return;
    if (next !== observedUserId) {
      releasePhoto();
      observedUserId = next;
      revision++;
      show({loading: true});
    }
    scheduleCheck();
  });
  win.addEventListener('focus', () => { if (snapshot.user || snapshot.failed) scheduleCheck(); });
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'visible' && (snapshot.user || snapshot.failed)) scheduleCheck();
  });
  win.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    revision++;
    show({loading: true});
    scheduleCheck();
  });
}

if (typeof document !== 'undefined') {
  const {db, capabilities} = await import('./jobs-backend.js');
  const mount = () => {
    if (!document.getElementById('public-account')) return;
    document.removeEventListener('jobs:public-render', mount);
    mountJobsPublicAccount(document, db.auth, capabilities,
      path => downloadJobsAvatar(db, path), userId => readJobsAvatar(db, userId));
  };
  document.addEventListener('jobs:public-render', mount);
  mount();
}

/* Before styles on public, candidate and staff pages; one preference, no hydration phase. */
(() => {
  const valid = value => ['light', 'dark', 'system', 'automatic'].includes(value) ? value : 'system';
  const read = () => { try { return valid(localStorage.getItem('gary-jobs-theme')); } catch { return 'system'; } };
  const media = matchMedia('(prefers-color-scheme: dark)');
  let preference = read();
  let timer;
  function apply() {
    clearTimeout(timer);
    const hour = new Date().getHours();
    const resolved = preference === 'automatic' ? (hour >= 6 && hour < 18 ? 'light' : 'dark')
      : preference === 'system' ? (media.matches ? 'dark' : 'light') : preference;
    if (preference === 'automatic' && !document.hidden) timer = setTimeout(apply, 60000 - Date.now() % 60000);
    const previous = window.garyJobsTheme;
    if (previous?.preference === preference && previous.resolved === resolved) return;
    document.documentElement.dataset.jobsTheme = resolved;
    document.documentElement.dataset.jobsThemePreference = preference;
    document.documentElement.style.colorScheme = resolved;
    window.garyJobsTheme = { preference, resolved };
    document.dispatchEvent(new CustomEvent('gary-jobs:theme', { detail: window.garyJobsTheme }));
  }
  window.setGaryJobsTheme = value => { preference = valid(value); try { localStorage.setItem('gary-jobs-theme', preference); } catch {} apply(); };
  media.addEventListener('change', apply);
  addEventListener('storage', event => { if (event.key === 'gary-jobs-theme' || event.key === null) { preference = read(); apply(); } });
  addEventListener('focus', apply);
  addEventListener('pageshow', apply);
  document.addEventListener('visibilitychange', apply);
  apply();
})();

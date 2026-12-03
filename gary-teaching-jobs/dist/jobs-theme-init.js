/* Before styles on public, candidate and staff pages; one preference, no hydration phase. */
(() => {
  const key = 'gary-jobs-theme';
  const normalize = value => value === 'light' || value === 'dark' ? value : 'automatic';
  function read() {
    try {
      const stored = localStorage.getItem(key);
      if (stored === 'system') localStorage.setItem(key, 'automatic');
      return normalize(stored);
    } catch { return 'automatic'; }
  }
  let preference = read();
  let timer;
  function apply() {
    clearTimeout(timer);
    const hour = new Date().getHours();
    const resolved = preference === 'automatic' ? (hour >= 6 && hour < 18 ? 'light' : 'dark') : preference;
    if (preference === 'automatic' && !document.hidden) timer = setTimeout(apply, 60000 - Date.now() % 60000);
    const previous = window.garyJobsTheme;
    if (previous?.preference === preference && previous.resolved === resolved) return;
    document.documentElement.dataset.jobsTheme = resolved;
    document.documentElement.dataset.jobsThemePreference = preference;
    document.documentElement.style.colorScheme = resolved;
    window.garyJobsTheme = { preference, resolved };
    document.dispatchEvent(new CustomEvent('gary-jobs:theme', { detail: window.garyJobsTheme }));
  }
  window.setGaryJobsTheme = value => { preference = normalize(value); try { localStorage.setItem(key, preference); } catch {} apply(); };
  addEventListener('storage', event => { if (event.key === key || event.key === null) { preference = read(); apply(); } });
  addEventListener('focus', apply);
  addEventListener('pageshow', apply);
  document.addEventListener('visibilitychange', apply);
  apply();
})();

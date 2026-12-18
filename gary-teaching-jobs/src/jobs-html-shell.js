import {readFile} from 'node:fs/promises';

export const jobsShell = readFile(new URL('../dist/index.html', import.meta.url), 'utf8')
  .catch(error => {
    if (error.code !== 'ENOENT') throw error;
    // Netlify bundles the function and preserves included files relative to the base directory.
    return readFile('dist/index.html', 'utf8');
  });

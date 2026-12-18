import discovery from '../../api/discovery.js';
import vacancy from '../../api/vacancy.js';

export const config = {
  path: ['/', '/sitemap.xml', '/api/discovery', '/api/vacancy', '/jobs/:slug', '/jobs/:slug/'],
};

export default async function jobs(request) {
  const {pathname} = new URL(request.url);
  const handler = pathname === '/api/vacancy' || pathname.startsWith('/jobs/')
    ? vacancy
    : discovery;
  let response;
  await handler({method: request.method, url: request.url}, {
    writeHead(status, headers) {
      return {
        end(body) {
          response = new Response(body, {status, headers});
        },
      };
    },
  });
  return response;
}

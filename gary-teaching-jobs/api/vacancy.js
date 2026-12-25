import {createClient} from '@supabase/supabase-js';
import {createJobsPublicClient} from '../dist/jobs-public-data.js';
import {escapeText, vacancyCard, vacancyPath, vacancySlug} from '../dist/jobs-public-content.js';
import {jobParagraphs,jobPosting,jobSchemaJson,jobsOrigin,vacancyAlternates,vacancyLanguagePath,vacancyLanguages,vacancySeoText} from '../dist/jobs-seo.js';
import {categoryOptions,locationOptions} from '../dist/jobs-vacancy-options.js';
import {jobsShell as shell} from '../src/jobs-html-shell.js';

const db = createJobsPublicClient(createClient);

export async function readPublishedVacancy(slug, client = db) {
  const signal=AbortSignal.timeout(8000);
  const {data, error} = await client.from('jobs_public_content')
    .select('id,kind,slug,title_en,title_vi,summary_en,summary_vi,body_en,body_vi,seo_title_en,seo_title_vi,seo_description_en,seo_description_vi,data,published_at,expires_on')
    .eq('kind', 'vacancy').eq('slug', slug).abortSignal(signal).maybeSingle();
  if (error) throw error;
  if(!data)return null;
  const fields=data.data||{}, refs=[];
  if(fields.employer_slug)refs.push(fields.employer_slug);
  if(fields.location_slug&&!locationOptions.some(option=>option.value===fields.location_slug))refs.push(fields.location_slug);
  if(fields.category_slug&&!categoryOptions.some(option=>option.value===fields.category_slug))refs.push(fields.category_slug);
  if(refs.length){
    const reference=await client.from('jobs_public_content').select('kind,slug,title_en,title_vi,data')
      .in('kind',['employer','location','category']).in('slug',refs).abortSignal(signal);
    if(!reference.error)data.seoReferences=reference.data||[];
  }
  return data;
}

function renderPublishedDetails(row,language) {
  const vi=language==='vi',pick=pair=>pair[vi?1:0];
  const job=vacancyCard(row,0,row.seoReferences||[],language);
  const workplace=[pick(job.employer),job.workplace,job.streetAddress,job.location].filter(Boolean).join(' · ');
  const deadline=/^\d{4}-\d{2}-\d{2}$/.test(row.expires_on||'')?row.expires_on:'';
  const hours=job.hoursLabel,category=pick(job.type);
  const summary=String(row[`summary_${language}`]||row.summary_en||row.summary_vi||'').trim();
  const cover=job.image;
  const requirements=job.requirements.map(pick).filter(Boolean);
  const salary=pick(job.salary),benefits=pick(job.benefit);
  return (category?`<p>${category}</p>`:'')
    + (workplace?`<p>${workplace}</p>`:'')
    + (job.date?`<p>${vi?'Ngày đăng':'Posted'} <time datetime="${escapeText(job.date)}">${escapeText(job.date)}</time></p>`:'')
    + (deadline?`<p>${vi?'Hạn nộp hồ sơ':'Applications close'} <time datetime="${deadline}">${deadline}</time></p>`:'')
    + (hours?`<p class="vacancy-hours">${job.flexibleHours?'<svg class="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>':''}${escapeText(hours)}</p>`:'')
    + (job.age?`<p>${vi?'Học sinh':'Students'} · ${job.age} ${vi?'tuổi':'years old'}</p>`:'')
    + (cover?`<figure class="vacancy-photo vacancy-photo--detail"><img src="${escapeText(cover.url)}" alt="${escapeText(pick(cover.alt))}" width="${cover.width}" height="${cover.height}" decoding="async"></figure>`:'')
    + (summary?`<p>${escapeText(summary)}</p>`:'')+jobParagraphs(row[`body_${language}`]||row.body_en||row.body_vi)
    + (requirements.length?`<section><h2>${vi?'Yêu cầu ứng tuyển':'What you’ll need'}</h2><ul>${requirements.map(value=>`<li>${value}</li>`).join('')}</ul></section>`:'')
    + (salary||benefits?`<section><h2>${vi?'Lương và phúc lợi':'Salary and benefits'}</h2>${salary?`<p>${salary}</p>`:''}${benefits?`<p class="vacancy-copy">${benefits}</p>`:''}</section>`:'')
    + (job.employerWebsite?`<p><a href="${escapeText(job.employerWebsite)}">${vi?'Website nhà tuyển dụng':'Employer website'}</a></p>`:'')
    + (job.source!=='#opportunities'?`<p><a href="${escapeText(job.source)}">${vi?'Tin tuyển dụng gốc':'Original listing'}</a></p>`:'');
}

function renderVacancy(shell, row, {slug, language, status}) {
  const languages=vacancyLanguages(row);
  language=languages.includes(language)?language:languages[0]||language;
  const vi = language === 'vi';
  const text = field => String(row?.[`${field}_${language}`] || row?.[`${field}_en`] || row?.[`${field}_vi`] || '').trim();
  const heading = row ? text('title') : status === 503
    ? (vi ? 'Chưa thể tải tin tuyển dụng' : 'Vacancy could not be loaded')
    : (vi ? 'Tin tuyển dụng không còn khả dụng' : 'Vacancy unavailable');
  const message = status === 503
    ? (vi ? 'Vui lòng thử tải lại sau.' : 'Please try again shortly.')
    : (vi ? 'Xem danh sách vị trí đang tuyển.' : 'Browse current opportunities to find another role.');
  const {title,description}=row?vacancySeoText(row,language):{title:`${heading} | Vietnam English Teaching Jobs`,description:message};
  const url = row ? jobsOrigin + vacancyLanguagePath(slug,language,languages) : '';
  const alternates=vacancyAlternates(slug,languages).map(([lang,href])=>
    `<link rel="alternate" hreflang="${lang}" href="${escapeText(href)}" data-vacancy-alternate>`).join('');
  const posting=row&&jobPosting(row,language,row.seoReferences);
  const metadata = row
    ? `<link rel="canonical" href="${escapeText(url)}"><meta property="og:url" content="${escapeText(url)}">${alternates}`
      + (posting?`<script type="application/ld+json" data-vacancy-schema>${jobSchemaJson(posting)}</script>`:'')
    : '<meta name="robots" data-vacancy-robots content="noindex,follow">';
  const languageLinks=languages.length===2?`<nav aria-label="${vi?'Ngôn ngữ':'Language'}" data-squish-key="jobs-vacancy-page-language">${languages.map(lang=>
    `<a lang="${lang}" hreflang="${lang}" href="${escapeText(vacancyLanguagePath(slug,lang,languages))}" data-squish-target="${lang==='vi'?'on':'off'}"${language===lang?' aria-current="page"':''}>${lang==='en'?'English':'Tiếng Việt'}</a>`).join('<span aria-hidden="true"> · </span>')}</nav>`:'';
  const apply = row ? `/portal.html?${new URLSearchParams({access:'candidate', view:'apply', vacancy:row.id})}` : '';
  const published = row ? ` data-published-vacancy="${escapeText(slug)}"` : '';
  const main = `<main id="main" class="container section-pad"${published}><h1>${escapeText(heading)}</h1>`
    + languageLinks + (row?renderPublishedDetails(row,language):`<p>${escapeText(message)}</p>`)
    + `${apply ? `<p><a class="button" href="${escapeText(apply)}">${vi ? 'Ứng tuyển' : 'Apply for this role'}</a></p>` : ''}`
    + `<p><a href="/#opportunities">${vi ? 'Xem tin đang tuyển' : 'Browse vacancies'}</a></p></main>`;

  return shell.replace('<html lang="en">', `<html lang="${language}" data-server-vacancy>`)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeText(title)}</title>`)
    .replace(/<link rel="canonical" href="[^"]*">|<meta property="og:url" content="[^"]*">/g,'')
    .replace(/(<meta (?:name="description"|property="og:description") content=")[^"]*(">)/g, (_, start, end) => start + escapeText(description) + end)
    .replace(/(<meta property="og:title" content=")[^"]*(">)/, (_, start, end) => start + escapeText(title) + end)
    .replace('</head>', () => `${metadata}\n</head>`)
    .replace(/<!-- vacancy-content:start -->[\s\S]*?<!-- vacancy-content:end -->/, () => main)
    .replace(/<noscript>[\s\S]*?<\/noscript>/, '');
}

export function createVacancyHandler(load = readPublishedVacancy) {
  return async function vacancy(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, {Allow:'GET, HEAD'}).end(); return; }
    const url = new URL(req.url, jobsOrigin);
    const requestedSlug = url.pathname.startsWith('/jobs/') ? vacancySlug(url.pathname) : (req.query?.slug ?? url.searchParams.get('slug'));
    const slug = vacancyPath(requestedSlug) ? requestedSlug : null;
    const language = (req.query?.lang ?? url.searchParams.get('lang')) === 'vi' ? 'vi' : 'en';
    let status = 404, row = null;
    if (slug) {
      try {
        row = await load(slug);
        if (row && (row.kind !== 'vacancy' || row.slug !== slug)) throw new Error('Invalid vacancy snapshot');
        if (row?.expires_on && row.expires_on<new Date().toISOString().slice(0,10)) row=null;
        if (row) status = 200;
      } catch { row = null; status = 503; }
    }
    const json = url.pathname === '/api/vacancy' && (req.query?.format ?? url.searchParams.get('format')) === 'json';
    const type = json ? 'application/json' : 'text/html';
    const headers = {'Content-Type':type+'; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
      'X-Frame-Options':'SAMEORIGIN', 'Referrer-Policy':'strict-origin-when-cross-origin'};
    if (status === 503) headers['Retry-After'] = '60';
    const body = req.method === 'HEAD' ? undefined : json ? JSON.stringify(row) : renderVacancy(await shell, row, {slug, language, status});
    res.writeHead(status, headers).end(body);
  };
}

export default createVacancyHandler();

import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {JSDOM} from 'jsdom';
import {createClient} from '../dist/vendor/supabase.js';
import * as vacancyOptions from '../dist/jobs-vacancy-options.js';
import {forgetApplications, mountApplications} from '../dist/jobs-applications.js';

const wait = (time = 0) => new Promise(resolve => setTimeout(resolve, time));
const source = (await Promise.all(['jobs-backend.js', 'jobs-applications-data.js'].map(name => readFile(new URL('../dist/' + name, import.meta.url), 'utf8'))))
  .join('\n').replace(/^import .*$/gm, '').replace(/^export /gm, '');

// The real data layer and Supabase client, with recorded requests instead of a network.
function backend({body = [], total = body.length} = {}) {
  const requests = [];
  const context = vm.createContext({
    ...vacancyOptions, jobsConfig: {supabaseUrl: 'https://jobs-fixture.supabase.co', publishableKey: 'fixture'},
    createClient: (url, key) => createClient(url, key, {
      auth: {persistSession: false, autoRefreshToken: false},
      global: {fetch: async (input, {method} = {}) => {
        requests.push(Object.assign(new URL(input).searchParams, {method}));
        return new Response(JSON.stringify(body), {headers: {'content-type': 'application/json', 'content-range': `0-0/${total}`}});
      }}
    })
  });
  vm.runInContext(source + '\nglobalThis.api={applicationList,staffApplicationList,applicationCounts,applicationTotal,STAGES,STAGE_LABELS};', context);
  return {...context.api, requests};
}
const {STAGES, STAGE_LABELS} = backend();

const me = 'staff-me', colleague = 'staff-colleague';
const roster = [{user_id: colleague, full_name: 'Recruitment team', role: 'recruiter'}, {user_id: me, full_name: 'Recruitment team', role: 'admin'}];
const applicant = (id, changes = {}) => ({
  id, candidate_id: 'candidate-' + id, receipt_code: 'GJ-' + id, vacancy_id: 'vacancy-1', vacancy_title: 'English teacher', stage: 'submitted',
  assigned_staff_id: null, created_at: '2026-12-20T03:00:00Z', version: 1, message: 'I have taught for three years.\nWhen can I start?',
  jobs_candidates: {full_name: 'Test Person ' + id, email: `person.${id.toLowerCase()}@example.test`, phone: '+84 900 000 001', current_location: 'Hà Nội'}, ...changes
});

const daysAgo = days => { const date = new Date(); date.setHours(12, 0, 0, 0); date.setDate(date.getDate() - days); return date.toISOString(); };
// Answers like the server does: filtered, sorted and in pages of 20.
const serve = rows => async ({page = 1, sort, stage, assignee, open, since, before}) => {
  const found = rows.filter(row => (!stage || row.stage === stage) && (!open || !['hired', 'rejected', 'withdrawn'].includes(row.stage))
    && (!assignee || (assignee === 'unassigned' ? !row.assigned_staff_id : row.assigned_staff_id === assignee))
    && (!since || row.created_at >= since) && (!before || row.created_at < before))
    .sort((a, b) => (sort === 'oldest' ? 1 : -1) * a.created_at.localeCompare(b.created_at));
  return {records: structuredClone(found.slice((page - 1) * 20, page * 20)), total: found.length};
};

function page({rows = [applicant('A'), applicant('B')], total = rows.length, adapter = {}, dom, ...options} = {}) {
  dom ??= new JSDOM('<main></main>', {url: 'https://jobs.garyhome.vn/portal.html', pretendToBeVisual: true});
  const w = dom.window, root = w.document.querySelector('main');
  const calls = {list: [], counts: [], totals: [], detail: [], transition: [], notes: [], documents: [], notify: [], errors: [], warnings: [], routes: [], profiles: [], confirms: 0};
  let leave = true;
  w.confirm = () => { calls.confirms++; return leave; };
  const details = new Map(rows.map(row => [row.id, {
    application: row, events: [{stage: 'submitted', actor_id: row.candidate_id, created_at: row.created_at}], documents: [], notes: []
  }]));
  const controller = mountApplications(root, {
    stages: STAGES, stageLabels: STAGE_LABELS, roster, userId: me, errorText: error => 'Problem: ' + error.message,
    notify: message => calls.notify.push(message), onError: (error, message) => { calls.errors.push(error); if (message) calls.warnings.push(message); },
    route: (id, method, state) => { calls.routes.push([id, method]); w.history[method](state, '', '?application=' + id); }, openProfile: id => calls.profiles.push(id),
    adapter: {
      async list(query) { calls.list.push(query); return {records: rows, total}; },
      async counts(query) { calls.counts.push(query); return {total, stages: {submitted: total}}; },
      async total(query) { calls.totals.push(query); return 0; },
      async detail(id) { calls.detail.push(id); return structuredClone(details.get(id)); },
      async transition(id, stage, assignee, version) {
        calls.transition.push([id, stage, assignee, version]);
        const {application, events} = details.get(id);
        Object.assign(application, {stage, assigned_staff_id: assignee, version: version + 1});
        events.unshift({stage, actor_id: me, created_at: '2026-12-21T03:00:00Z'});
        return structuredClone(application);
      },
      async addNote(id, body) { calls.notes.push([id, body]); details.get(id).notes.unshift({body, actor_id: me, created_at: '2026-12-21T04:00:00Z'}); },
      async openDocument(item) { calls.documents.push(item.file_name); },
      async photo() { return ''; },
      ...adapter
    }, ...options
  });
  const get = selector => root.querySelector(selector), all = selector => [...root.querySelectorAll(selector)];
  const text = selector => get(selector)?.textContent.replace(/\s+/g, ' ').trim();
  const fire = (selector, type) => get(selector).dispatchEvent(new w.Event(type, {bubbles: true, cancelable: true}));
  return {
    dom, w, root, controller, calls, details, get, all, text,
    async click(selector) { get(selector).click(); await wait(); },
    async open(id) { get(`[data-app-action=open][data-id="${id}"]`).click(); await wait(); },
    async choose(selector, value) { get(selector).value = value; fire(selector, 'change'); await wait(); },
    type(selector, value) { get(selector).value = value; fire(selector, 'input'); },
    async submit(selector) { fire(selector, 'submit'); await wait(); },
    refuseLeaving() { leave = false; },
    close() { controller.destroy(); w.close(); }
  };
}

// On small screens the open application replaces the list.
function smallScreen({w: {document}}) {
  const style = document.createElement('style');
  style.textContent = '.jobs-apps[data-open=true] .jobs-apps-list{display:none}';
  document.head.append(style);
}

test('one search covers the candidate, contact details, role and receipt code, and treats symbols as plain text', async () => {
  const api = backend({body: [{id: 'A'}], total: 41});
  const result = await api.staffApplicationList({page: 3, query: '  An, (b) "x" 50%_ * ', stage: 'interview', assignee: 'unassigned'});
  assert.equal(result.total, 41);
  const [request] = api.requests, term = '"%An, (b) \\"x\\" 50\\\\%\\\\_%"', [, words] = request.get('match.or').match(/^\(full_name\.imatch\.("(?:[^"\\]|\\.)*")/s);
  assert.equal(request.get('match.or'), `(full_name.imatch.${words},email.ilike.${term})`);
  assert.equal(request.get('or'), `(vacancy_title.imatch.${words},match.not.is.null,receipt_code.ilike.${term})`);
  assert.equal(await finds('An, (b) "x" 50%_', {full_name: 'Trần Văn An, (B) "x" 50%_'}), true);
  assert.equal(await finds('An, (b) "x" 50%_', {full_name: 'Trần Văn An, b "x" 50%_'}), false, 'brackets are plain text');
  assert.equal(request.get('order'), 'created_at.desc,id.asc');
  assert.equal(request.get('stage'), 'eq.interview');
  assert.equal(request.get('assigned_staff_id'), 'is.null');
  assert.deepEqual([request.get('offset'), request.get('limit')], ['40', '20']);
  assert.doesNotMatch(request.get('select'), /\*|message|email|phone/, 'the list reads only what it shows');
  await api.applicationList({candidateId: 'candidate-1'});
  assert.equal(api.requests[1].get('candidate_id'), 'eq.candidate-1');
  assert.equal(api.requests[1].has('or'), false);
});

// Whether a search finds an application, decided by a real database from the conditions it receives.
const database = new PGlite();
after(() => database.close());
async function finds(typed, stored) {
  const api = backend();
  await api.staffApplicationList({query: typed});
  const [request] = api.requests, conditions = [...`${request.get('match.or')} ${request.get('or')}`.matchAll(/(\w+)\.(imatch|ilike)\."((?:[^"\\]|\\.)*)"/gs)];
  const sql = conditions.map(([, , operator], i) => `$${i * 2 + 1}::text ${operator === 'imatch' ? '~*' : 'ilike'} $${i * 2 + 2}::text`).join(' or ');
  const {rows: [{found}]} = await database.query(`select ${sql} as found`, conditions.flatMap(([, field, , value]) => [stored[field] ?? '', value.replace(/\\(.)/gs, '$1')]));
  return found;
}

test('names and roles are found with or without accents, however they were typed', async () => {
  for (const [typed, stored, expected] of [
    ['Nguyen', 'Nguyễn Thị Lan', true], ['nguyễn thị', 'NGUYEN THI LAN', true], ['nguyen', 'Nguyễn'.normalize('NFD'), true], ['Nguyễn'.normalize('NFD'), 'Nguyễn', true],
    ['do duc', 'Đỗ Đức Đạt', true], ['Đỗ', 'Do Duc Dat', true], ['Munoz', 'Muñoz', true], ['Muñoz', 'Muñoz', true], ['muller', 'Müller', true],
    ['Anh', 'Trần Vân', false], ['Le', 'Lộ', false], ['a.b', 'axb', false]
  ]) for (const field of ['full_name', 'vacancy_title']) assert.equal(await finds(typed, {[field]: stored}), expected, `${typed} / ${stored} / ${field}`);
});

test('a search matches from the start of a word, so a name does not list unrelated applications', async () => {
  for (const [typed, field, stored, expected] of [
    ['Duc', 'full_name', 'Trần Văn Đức', true], ['Duc', 'vacancy_title', 'General introduction', false], ['Vân', 'full_name', 'Trần Vân', true], ['An', 'full_name', 'Trần Vân', false],
    ['An', 'full_name', 'Lê Anh', true], ['An', 'vacancy_title', 'Art and Design Teacher', false], ['An', 'vacancy_title', 'English Teacher, Hội An', true], ['Hà', 'vacancy_title', 'Teacher in Hanoi', false],
    ['kin', 'vacancy_title', 'IELTS/Kindergarten Teacher', true], ['teach', 'vacancy_title', 'Co-teacher', true], ['(part', 'vacancy_title', 'Teacher (part-time)', true], ['伟', 'full_name', '王伟', true],
    ['Mai', 'email', 'person@gmail.com', false], ['mai', 'email', 'PERSON@GMAIL.COM', false], ['Mai', 'email', 'le_mai@example.test', true], ['Mai', 'email', '90MAI.LE@EXAMPLE.TEST', true], ['Hồ', 'email', 'person@hotmail.com', false], ['An', 'email', 'lan.tran@example.test', false],
    ['Hương', 'email', 'huong.le@example.test', true], ['gmail', 'email', 'person@gmail.com', true], ['son@gm', 'email', 'person@gmail.com', true], ['le89', 'email', 'huongle89@example.test', true], ['uong.l', 'email', 'huong.le@example.test', true], ['uong_l', 'email', 'huong_le@example.test', true], ['Phuong', 'email', 'phuonganh@example.test', true],
    ['Ba', 'receipt_code', 'GJ-00BA11223344', false], ['ba1', 'receipt_code', 'GJ-00BA11223344', true], ['gj-00ba11223344', 'receipt_code', 'GJ-00BA11223344', true], ['3344', 'receipt_code', 'GJ-00BA11223344', true]
  ]) assert.equal(await finds(typed, {[field]: stored}), expected, `${typed} / ${stored}`);
});

test('a phone number is found however it was typed or saved', async () => {
  const written = ['0900000002', '0900 000 002', '+84 900 000 002', '+84900000002', '84900000002', '0084 900.000.002', '(+84) 0900-000-002', '900 000 002'];
  for (const phone of written) for (const typed of [...written, '0900', '0900 00', '+84 900 0', '0084 900', '84900', '0002', '000 002', '\u202a+84 900 000 002\u202c']) assert.equal(await finds(typed, {phone}), true, `${typed} / ${phone}`);
  for (const [typed, phone, expected] of [
    ['0900000003', '0900000002', false], ['0345', '+84 900 112 345', false], ['12 345', '+84 900 112 345', true], ['B2', '0900 000 002', false], ['0845 123 456', '+84 845 123 456', true], ['845123456', '0845 123 456', true], ['024 3825 1234', '(+84) 24 3825 1234', true],
    ['+44 7700 900123', '07700 900123', true], ['07700900123', '+44 (0)7700 900-123', true], ['0912 345 678', '0900 000 002 / +84 912 345 678', true], ['84', '0900 000 002', false], ['0', '+84 911 111 111', false]
  ]) assert.equal(await finds(typed, {phone}), expected, `${typed} / ${phone}`);
});

test('the totals use the same conditions as the list, and read no applications', async () => {
  const api = backend({total: 7});
  assert.equal(await api.applicationTotal({assignee: 'unassigned', open: true}), 7);
  assert.equal(await api.applicationTotal({open: true, before: '2026-12-22T00:00:00.000Z'}), 7);
  await api.staffApplicationList({open: true, before: '2026-12-22T00:00:00.000Z', sort: 'oldest'});
  const [unassigned, waiting, list] = api.requests;
  assert.deepEqual([unassigned.method, waiting.method, list.method], ['HEAD', 'HEAD', 'GET']);
  assert.equal(unassigned.get('assigned_staff_id'), 'is.null');
  for (const request of [unassigned, waiting, list]) assert.equal(request.get('stage'), 'not.in.(hired,rejected,withdrawn)');
  for (const request of [waiting, list]) assert.equal(request.get('created_at'), 'lt.2026-12-22T00:00:00.000Z');
  assert.equal(list.get('order'), 'created_at.asc,id.asc');
  await api.applicationTotal({since: '2026-12-22T00:00:00.000Z'});
  assert.equal(api.requests.at(-1).get('created_at'), 'gte.2026-12-22T00:00:00.000Z');
});

test('stage counts ignore the chosen stage and stay away when they would be incomplete', async () => {
  const api = backend({body: [{stage: 'submitted'}, {stage: 'hired'}, {stage: 'submitted'}]});
  const counts = await api.applicationCounts({stage: 'hired', assignee: me});
  assert.deepEqual(JSON.parse(JSON.stringify(counts)), {total: 3, stages: {submitted: 2, hired: 1}});
  assert.equal(api.requests[0].has('stage'), false);
  assert.equal(api.requests[0].get('assigned_staff_id'), 'eq.' + me);
  assert.equal(await backend({body: [{stage: 'submitted'}], total: 1200}).applicationCounts(), null);
});

test('the list leads with the candidate and tells staff with the same name apart', async () => {
  const h = page({rows: [applicant('A', {assigned_staff_id: me}), applicant('B', {assigned_staff_id: colleague, vacancy_id: null, vacancy_title: 'General introduction'}), applicant('<C>', {vacancy_id: null, vacancy_title: 'Deleted vacancy title'})], total: 50});
  try {
    await h.controller.ready; await wait();
    assert.equal(h.text('h1'), 'Applications');
    assert.equal(h.text('#page-count'), '1–3 of 50 applications');
    const rows = h.all('.jobs-apps-row');
    assert.equal(rows[0].querySelector('strong').textContent, 'Test Person A');
    assert.match(rows[0].textContent, /Submitted.*English teacher.*Recruitment team 2 \(you\)/s);
    assert.match(rows[1].textContent, /Recruitment team 1$/);
    assert.match(rows[2].textContent, /<C>.*Deleted vacancy title.*Unassigned/s);
    assert.equal(h.get('[data-app-stages] [data-stage=""]').textContent, 'All 50');
    assert.equal(h.get('[data-app-stages] [data-stage=hired]').textContent, 'Hired 0');
    h.controller.setLanguage('vi');
    assert.equal(h.text('h1'), 'Hồ sơ ứng tuyển');
    assert.equal(h.text('#page-count'), '1–3 trong 50 hồ sơ');
    assert.match(h.all('.jobs-apps-row')[1].textContent, /Giới thiệu chung.*Nhóm tuyển dụng 1/s);
    assert.match(h.get('#application-filters select').textContent, /Nhóm tuyển dụng 2 \(bạn\)/);
  } finally { h.close(); }
});

test('filters apply as they change, show only the latest answer and are kept for this tab until sign-out', async () => {
  const waiting = [];
  const h = page({adapter: {list: query => new Promise(resolve => waiting.push({query, resolve}))}});
  try {
    waiting[0].resolve({records: [applicant('A')], total: 1});
    await h.controller.ready;
    assert.equal(h.get('[data-app-action=clear]').disabled, true);
    await h.click('[data-app-stages] [data-stage=screening]');
    await h.choose('#application-filters select', me);
    assert.deepEqual(waiting.slice(1).map(({query}) => [query.stage, query.assignee]), [['screening', ''], ['screening', me]]);
    waiting[2].resolve({records: [applicant('New')], total: 1}); await wait();
    waiting[1].resolve({records: [applicant('Old')], total: 1}); await wait();
    assert.match(h.text('#applications-list'), /Test Person New/);
    assert.doesNotMatch(h.text('#applications-list'), /Old/);

    h.type('#application-filters input', ' person ');
    assert.equal(waiting.length, 3, 'typing waits for a pause');
    await wait(450);
    assert.deepEqual({...waiting[3].query}, {page: 1, sort: 'newest', query: 'person', stage: 'screening', assignee: me});
    assert.deepEqual({...h.calls.counts.at(-1)}, {query: 'person', assignee: me});
    waiting[3].resolve({records: [applicant('A')], total: 1}); await wait();
    await h.choose('[data-app-sort]', 'oldest');

    h.controller.destroy();
    const again = page({dom: h.dom});
    await again.controller.ready; await wait();
    assert.deepEqual({...again.calls.list[0]}, {page: 1, sort: 'oldest', query: 'person', stage: 'screening', assignee: me});
    assert.equal(again.get('#application-filters input').value, 'person');
    assert.equal(again.get('[data-app-stages] [data-stage=screening]').getAttribute('aria-pressed'), 'true');
    await again.click('[data-app-action=clear]');
    assert.deepEqual({...again.calls.list.at(-1)}, {page: 1, sort: 'oldest', query: '', stage: '', assignee: ''});
    assert.equal(h.w.document.activeElement, again.get('#application-filters input'));
    again.controller.destroy();
    forgetApplications(h.w, me);
    assert.equal(h.w.sessionStorage.length, 0);
  } finally { h.close(); }
});

test('an open application separates contact details, message, files, notes and history', async () => {
  const h = page({rows: [applicant('A', {stage: 'screening', message: 'Hello <b>team</b>'}), applicant('B', {jobs_candidates: {full_name: 'No Contact'}})]});
  Object.assign(h.details.get('A'), {
    events: [
      {stage: 'screening', actor_id: colleague, created_at: '2026-12-23T03:00:00Z'}, {stage: 'screening', actor_id: 'someone-who-left', created_at: '2026-12-22T03:00:00Z'},
      {stage: 'submitted', actor_id: me, created_at: '2026-12-21T03:00:00Z'}, {stage: 'submitted', actor_id: 'candidate-A', created_at: '2026-12-20T03:00:00Z'}],
    documents: [{file_name: 'cv-a.pdf', mime_type: 'application/pdf', size_bytes: 251904}],
    notes: [{body: 'Call after 5 pm', actor_id: colleague, created_at: '2026-12-22T09:30:00Z'}]
  });
  try {
    await h.controller.ready;
    assert.match(h.text('#application-detail'), /Choose an application/);
    await h.open('A');
    assert.equal(h.text('#application-name'), 'Test Person A');
    assert.equal(h.get('.jobs-apps-row[data-id=A]').getAttribute('aria-current'), 'true');
    assert.equal(h.get('.jobs-apps-facts a[href^="mailto:"]').getAttribute('href'), 'mailto:person.a@example.test');
    assert.equal(h.get('.jobs-apps-facts a[href^="tel:"]').getAttribute('href'), 'tel:+84900000001');
    assert.match(h.text('.jobs-apps-facts'), /GJ-A/);
    assert.deepEqual(h.all('.jobs-apps-card h3').map(node => node.textContent.trim().split('\n')[0]),
      ['Stage and decision', 'Assigned to', 'Message from the candidate', 'CV and documents', 'Team notes Candidates cannot see these']);
    assert.equal(h.get('.jobs-apps-quote').textContent, 'Hello <b>team</b>');
    assert.equal(h.get('.jobs-apps-track [aria-current=step]').textContent, 'Screening');
    assert.match(h.text('.jobs-apps-flag'), /Nobody is handling/);
    assert.match(h.text('.jobs-apps-files'), /PDF.*cv-a\.pdf.*246 KB/);
    await h.click('[data-app-action=document]');
    assert.deepEqual(h.calls.documents, ['cv-a.pdf']);
    assert.match(h.text('.jobs-apps-note-list'), /Call after 5 pm.*Recruitment team 1 · 22\/12\/2026/);

    // The old "Progress (latest 100 events)" list repeated a stage whenever the person changed.
    assert.equal(h.get('.jobs-apps-log').open, false);
    assert.equal(h.text('.jobs-apps-log summary'), 'History 4');
    assert.deepEqual(h.all('.jobs-apps-history strong').map(node => node.textContent),
      ['Person assigned was changed', 'Stage changed to Screening', 'Person assigned was changed', 'Application received']);
    assert.match(h.text('.jobs-apps-history li:nth-child(2) small'), /^Former team member · /);
    assert.doesNotMatch(h.text('.jobs-apps-history li:last-child small'), /·/);
    assert.doesNotMatch(h.root.textContent, /100/);
    await h.open('B');
    assert.equal(h.all('.jobs-apps-missing').length, 3);
    assert.equal(h.all('.jobs-apps-facts a').length, 0);
  } finally { h.close(); }
});

test('every stage decision asks first, and only confirming it saves', async () => {
  const h = page({rows: [applicant('A', {assigned_staff_id: colleague})]});
  const moves = () => h.all('[data-app-action=move]').map(button => button.textContent.trim());
  try {
    await h.controller.ready; await h.open('A');
    assert.deepEqual(moves(), ['Move to Screening', 'Not selected', 'Candidate withdrew']);
    await h.click('[data-app-action=move][data-stage=rejected]');
    assert.match(h.text('.jobs-apps-confirm'), /Mark Test Person A as not selected\? This is final and cannot be undone\. The candidate will see it/);
    assert.equal(h.get('.jobs-apps-confirm').dataset.tone, 'final');
    assert.equal(h.w.document.activeElement, h.get('#application-confirm'), 'a second key press cannot confirm by accident');
    assert.equal(h.calls.transition.length, 0);
    h.get('#application-confirm').dispatchEvent(new h.w.KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    assert.equal(h.get('.jobs-apps-confirm'), null);
    assert.equal(h.w.document.activeElement.dataset.stage, 'rejected');

    await h.click('[data-app-action=move][data-stage=screening]');
    assert.match(h.text('.jobs-apps-confirm'), /Move Test Person A to Screening\? The candidate will see the new stage in their account, and it cannot be moved back/);
    await h.click('[data-app-action=confirm-move]');
    assert.deepEqual(h.calls.transition, [['A', 'screening', colleague, 1]]);
    assert.deepEqual(h.calls.notify, ['Stage changed to Screening.']);
    assert.equal(h.calls.list.length, 2, 'the list follows the new stage');
    assert.equal(h.calls.totals.length, 6, 'and so do the totals');
    assert.deepEqual(moves(), ['Move to Shortlisted', 'Not selected', 'Candidate withdrew']);

    await h.click('[data-app-action=move][data-stage=rejected]');
    await h.click('[data-app-action=confirm-move]');
    assert.deepEqual(h.calls.transition[1], ['A', 'rejected', colleague, 2]);
    assert.deepEqual(moves(), []);
    assert.match(h.text('.jobs-apps-outcome'), /Not selected This application is closed/);
  } finally { h.close(); }
});

test('assignment saves by itself, and someone who left is never saved again', async () => {
  const h = page({rows: [applicant('A'), applicant('B', {assigned_staff_id: 'someone-who-left'})]});
  try {
    await h.controller.ready; await h.open('A');
    await h.click('[data-app-action=claim]');
    assert.deepEqual(h.calls.transition, [['A', 'submitted', me, 1]]);
    assert.deepEqual(h.calls.notify, ['Assigned to Recruitment team 2 (you).']);
    assert.equal(h.get('[data-app-action=claim]'), null);
    assert.equal(h.get('.jobs-apps-flag'), null);
    await h.choose('[data-part=owner] select', '');
    assert.deepEqual(h.calls.transition[1], ['A', 'submitted', null, 2]);

    await h.open('B');
    assert.equal(h.get('[data-part=owner] select').selectedOptions[0].textContent, 'Former team member');
    assert.match(h.text('[data-part=owner]'), /no longer handles applications/);
    await h.click('[data-app-action=move][data-stage=screening]');
    assert.match(h.text('.jobs-apps-confirm'), /It will become unassigned/);
    await h.click('[data-app-action=confirm-move]');
    assert.deepEqual(h.calls.transition[2], ['B', 'screening', null, 1]);
  } finally { h.close(); }
});

test('a staff list that did not load never removes the person assigned', async () => {
  const h = page({rows: [applicant('A', {assigned_staff_id: colleague})], roster: []});
  try {
    await h.controller.ready; await h.open('A');
    assert.equal(h.get('[data-part=owner] select').selectedOptions[0].textContent, 'Name unavailable');
    assert.doesNotMatch(h.text('#application-detail'), /no longer|Former|Nobody/);
    await h.click('[data-app-action=move][data-stage=screening]');
    assert.doesNotMatch(h.text('.jobs-apps-confirm'), /unassigned/);
    await h.click('[data-app-action=confirm-move]');
    assert.deepEqual(h.calls.transition, [['A', 'screening', colleague, 1]]);
  } finally { h.close(); }
});

test('each total shows how many applications need attention, and filters the list to exactly those', async () => {
  const rows = [applicant('A', {created_at: daysAgo(7)}), applicant('B', {created_at: daysAgo(9), assigned_staff_id: me}), applicant('C', {created_at: daysAgo(6)}),
    applicant('D', {created_at: daysAgo(10), stage: 'rejected'}), applicant('E', {created_at: daysAgo(0), assigned_staff_id: colleague})];
  const adapter = {list: serve(rows), total: async query => (await serve(rows)(query)).total};
  const h = page({rows, adapter});
  const totals = () => h.all('[data-app-totals] button').map(button => button.textContent.replace(/\s+/g, ' ').trim());
  const people = () => h.all('.jobs-apps-row strong').map(node => node.textContent.at(-1)).join('');
  try {
    await h.controller.ready; await wait();
    assert.deepEqual(totals(), ['2 Not assigned yet', '2 New in the last 7 days', '2 Waiting 7 days or more']);
    assert.equal(people(), 'ECABD');
    const meta = h.all('.jobs-apps-meta').map(node => node.textContent.trim());
    assert.match(meta[0], /^Applied today · Recruitment team 1$/);
    assert.match(meta[1], /^Waiting 6 days · Unassigned$/);
    assert.match(meta[4], /^\d\d\/\d\d\/\d{4} · Unassigned$/, 'a closed application no longer waits');
    assert.deepEqual(h.all('.jobs-apps-meta span em').map(node => node.textContent), ['Waiting 7 days', 'Waiting 9 days']);

    h.type('#application-filters input', 'someone');
    await h.click('[data-quick=waiting]');
    assert.equal(people(), 'BA', 'the longest wait comes first');
    assert.equal(h.get('[data-app-sort]').value, 'oldest');
    assert.equal(h.get('#application-filters input').value, '', 'the number and the list match, so nothing else filters');
    assert.equal(h.get('[data-quick=waiting]').getAttribute('aria-pressed'), 'true');
    const {open, before} = h.calls.counts.at(-1);
    assert.equal(open, true); assert.ok(before, 'the stage tabs count the same applications');
    await h.choose('#application-filters select', me);
    assert.equal(people(), 'B', 'a person narrows it further');

    await h.click('[data-quick=unassigned]');
    assert.equal(people(), 'AC');
    assert.equal(h.get('#application-filters select').value, '');
    await h.choose('#application-filters select', colleague);
    assert.equal(h.get('[data-quick=unassigned]').getAttribute('aria-pressed'), 'false', 'a person and "not assigned" exclude each other');
    assert.equal(people(), 'E');

    await h.click('[data-quick=new]');
    assert.equal(people(), 'CE');
    h.controller.destroy();
    const again = page({rows, adapter, dom: h.dom});
    await again.controller.ready;
    assert.equal(again.get('[data-quick=new]').getAttribute('aria-pressed'), 'true');
    await again.click('[data-quick=new]');
    assert.equal(again.all('.jobs-apps-row').length, 5, 'choosing it again shows everything');
    again.controller.destroy();
  } finally { h.close(); }
});

test('after a decision the main button leads to the next application that still needs one', async () => {
  const rows = ['A', 'B', 'C', 'D', 'E'].map((id, index) => applicant(id, {created_at: daysAgo(index), stage: id === 'B' ? 'rejected' : 'submitted'}));
  const h = page({rows, adapter: {list: serve(rows)}});
  const next = () => h.get('[data-app-action=next-application]'), variant = selector => h.get(selector).dataset.buttonVariant;
  const decide = async stage => { await h.click(`[data-app-action=move][data-stage=${stage}]`); h.get('[data-app-action=confirm-move]').focus(); await h.click('[data-app-action=confirm-move]'); await wait(); };
  try {
    await h.controller.ready; await h.open('A');
    assert.equal(next().dataset.buttonVariant, 'view', 'quiet until something is decided');
    await decide('screening');
    assert.equal(next().dataset.buttonVariant, 'confirm');
    assert.equal(variant('[data-app-action=move][data-stage=shortlisted]'), 'view', 'only one main button');
    assert.equal(h.w.document.activeElement, next());
    next().click(); await wait();
    assert.equal(h.text('#application-name'), 'Test Person C', 'a closed application is skipped');
    assert.equal(h.w.document.activeElement.id, 'application-name');
    assert.equal(h.get('.jobs-apps-row[aria-current=true]').dataset.id, 'C');
    assert.equal(next().dataset.buttonVariant, 'view');

    await h.click('[data-app-stages] [data-stage=submitted]');
    await h.open('D');
    await decide('rejected');
    assert.deepEqual(h.all('.jobs-apps-row').map(row => row.dataset.id), ['C', 'E'], 'the decided application left this list');
    next().click(); await wait();
    assert.equal(h.text('#application-name'), 'Test Person E', 'the one that took its place, not the first');
    assert.equal(next(), null);
    assert.match(h.text('.jobs-apps-next'), /last application to go through/);
  } finally { h.close(); }
});

test('the next application can be on the next page, and a double tap does not skip a page', async () => {
  const rows = Array.from({length: 45}, (_, index) => applicant('P' + index, {created_at: daysAgo(index)}));
  const h = page({rows, adapter: {list: serve(rows)}});
  const next = async () => { h.get('[data-app-action=next-application]').click(); await h.click('[data-app-action=next-application]'); await wait(); };
  try {
    await h.controller.ready; await h.open('P19'); await next();
    assert.equal(h.text('#application-name'), 'Test Person P20');
    assert.equal(h.text('#page-count'), '21–40 of 45 applications');
    await h.open('P39'); await next();
    assert.equal(h.text('#application-name'), 'Test Person P40');
    assert.equal(h.text('#page-count'), '41–45 of 45 applications');
    await h.open('P44');
    assert.match(h.text('.jobs-apps-next'), /last application/);
  } finally { h.close(); }
});

const nextFailed = 'The next applications did not load. Check your connection and try again.';

test('when the next page does not load, the button says so and nothing more is requested until it is used', async () => {
  const rows = Array.from({length: 45}, (_, index) => applicant('P' + index, {created_at: daysAgo(index)})), answer = serve(rows), pages = [];
  let offline = false, release = () => {};
  const h = page({rows, adapter: {async list(query) {
    pages.push(query.page);
    if (pages.length > 1) await new Promise(done => { release = done; });
    if (offline) throw new Error('offline');
    return answer(query);
  }}});
  const button = () => h.get('.jobs-apps-next button'), area = () => h.text('.jobs-apps-next'), alert = () => h.get('.jobs-apps-next [role=alert]');
  const tap = async () => {
    button().focus(); button().click(); button().click();
    assert.equal(area(), 'Loading…');
    assert.equal(button().getAttribute('aria-busy'), 'true');
    assert.equal(h.w.document.activeElement, button());
    release(); await wait(); await wait();
  };
  smallScreen(h);
  try {
    await h.controller.ready; await h.open('P19');
    h.type('#note-form textarea', 'Half a note');
    offline = true; await tap();
    assert.equal(alert().textContent, nextFailed, 'read out where staff are, because the list is hidden');
    assert.equal(area(), nextFailed + 'Try again');
    assert.equal(h.w.document.activeElement, button());
    assert.equal(h.text('#application-name'), 'Test Person P19');
    assert.equal(h.get('#note-form textarea').value, 'Half a note');
    const shown = alert();
    await h.submit('#note-form'); await wait(30);
    assert.deepEqual(h.calls.notes, [['P19', 'Half a note']]);
    assert.equal(alert(), shown, 'the message is not read out again');
    assert.deepEqual(pages, [1, 2], 'nothing is loaded again by itself');
    h.controller.setLanguage('vi');
    assert.equal(area(), 'Chưa tải được các hồ sơ tiếp theo. Hãy kiểm tra kết nối rồi thử lại.Thử lại');
    h.controller.setLanguage('en');

    await tap();
    assert.equal(area(), nextFailed + 'Try again');
    offline = false; await tap();
    assert.equal(h.text('#application-name'), 'Test Person P20', 'trying again goes on to the next application');
    assert.equal(h.w.document.activeElement.id, 'application-name');
    assert.equal(area(), 'Next application');
    assert.deepEqual(pages, [1, 2, 2, 2], 'one request for each try');
    assert.deepEqual([h.calls.counts.length, h.calls.totals.length], [1, 3], 'the numbers are not read again');
  } finally { h.close(); }
});

test('leaving the page during a second try causes no error', async () => {
  const rows = Array.from({length: 21}, (_, index) => applicant('P' + index, {created_at: daysAgo(index)})), answer = serve(rows);
  let release = () => {}, tries = 0;
  const h = page({rows, adapter: {async list(query) {
    if (query.page > 1 && ++tries > 1) await new Promise(done => { release = done; });
    if (query.page > 1) throw new Error('offline');
    return answer(query);
  }}});
  await h.controller.ready; await h.open('P19');
  await h.click('.jobs-apps-next button'); await h.click('.jobs-apps-next button');
  assert.equal(h.text('.jobs-apps-next'), 'Loading…');
  h.controller.destroy(); release(); await wait(20);
  assert.equal(h.root.children.length, 0);
  h.w.close();
});

test('opening someone else while the next page loads keeps that application open', async () => {
  const rows = Array.from({length: 45}, (_, index) => applicant('P' + index, {created_at: daysAgo(index)})), answer = serve(rows);
  let release;
  const h = page({rows, adapter: {async list(query) { if (query.page > 1) await new Promise(done => { release = done; }); return answer(query); }}});
  try {
    await h.controller.ready; await h.open('P19');
    await h.click('[data-app-action=next-application]'); await h.open('P3');
    assert.equal(h.text('.jobs-apps-next'), 'Loading…');
    release(); await wait(); await wait();
    assert.equal(h.text('#application-name'), 'Test Person P3');
    assert.equal(h.text('.jobs-apps-next'), 'Next application');
  } finally { h.close(); }
});

test('a list that fails for another reason comes back without leaving the open application', async () => {
  const rows = Array.from({length: 45}, (_, index) => applicant('P' + index, {created_at: daysAgo(index)}));
  const asked = {list: 0, counts: 0}, offline = new Set(['list', 'counts']);
  const reply = (name, value) => async query => { asked[name]++; if (offline.has(name)) throw new Error('offline'); return value(query); };
  const h = page({rows, applicationId: 'P19', adapter: {list: reply('list', serve(rows)), counts: reply('counts', () => ({total: 45, stages: {submitted: 45}}))}});
  const area = () => h.text('.jobs-apps-next'), use = async selector => { h.get(selector).focus(); await h.click(selector); await wait(); };
  const stays = () => {
    assert.equal(h.text('#application-name'), 'Test Person P19');
    assert.equal(area(), 'Next application');
    assert.equal(h.w.document.activeElement, h.get('.jobs-apps-next button'));
  };
  try {
    // Opened from the notification email.
    await h.controller.ready; await wait();
    assert.equal(area(), nextFailed + 'Try again');
    assert.deepEqual(h.all('[role=alert]').map(alert => alert.closest('[id]').id), ['applications-list'], 'beside the list, only its own message is read out');
    offline.clear(); await use('.jobs-apps-next button'); stays();
    assert.deepEqual(asked, {list: 2, counts: 2}, 'the numbers were missing too');

    // The list has its own button, which leaves nothing to go on with later.
    offline.add('list'); await use('.jobs-apps-next button');
    offline.clear(); await use('#applications-list [data-app-action=reload]');
    assert.equal(area(), 'Next application');
    assert.deepEqual(asked, {list: 4, counts: 3});

    // After a save.
    offline.add('list'); await use('[data-app-action=claim]');
    assert.equal(h.calls.transition.length, 1);
    assert.equal(area(), nextFailed + 'Try again');
    offline.clear(); await use('.jobs-apps-next button'); stays();
    assert.deepEqual(asked, {list: 6, counts: 4}, 'only the list was missing');
    await use('.jobs-apps-next button');
    assert.equal(h.text('#application-name'), 'Test Person P20');
    assert.equal(asked.list, 6, 'already loaded');

    // Missing numbers do not make the first try ask for more than the next page.
    await h.open('P39'); offline.add('counts'); await use('[data-app-action=claim]');
    await use('.jobs-apps-next button');
    assert.equal(h.text('#application-name'), 'Test Person P40');
    assert.deepEqual(asked, {list: 8, counts: 5});
  } finally { h.close(); }
});

test('ticked applications are assigned together, and only what changes is saved', async () => {
  const rows = [applicant('A', {assigned_staff_id: me}), applicant('B', {version: 4}), applicant('C', {stage: 'interview'}), applicant('D', {stage: 'hired'})];
  let clash = false;
  const h = page({rows, adapter: {list: serve(rows)}});
  const box = id => h.get(`[data-app-pick="${id}"]`), all = () => h.get('[data-app-pick-all]'), bar = () => h.get('[data-app-bulk]');
  const assign = async person => { h.get('[data-app-bulk] select').value = person; await h.submit('[data-app-bulk]'); await wait(); };
  try {
    await h.controller.ready; await h.open('B');
    h.type('#note-form textarea', 'Half a note');
    assert.equal(bar().hidden, true);
    assert.equal(box('D').disabled, true, 'closed applications keep their history');
    assert.equal(box('B').getAttribute('aria-label'), 'Select Test Person B');
    box('B').click();
    assert.equal(bar().hidden, false);
    assert.equal(h.text('[data-app-picked]'), '1 selected');
    assert.equal(all().indeterminate, true);
    all().click();
    assert.equal(h.text('[data-app-picked]'), '3 selected');
    h.get('[data-app-bulk] button[type=submit]').focus();
    await assign(me);
    assert.equal(h.w.document.activeElement, all(), 'focus returns to the start of the list');
    assert.deepEqual(h.calls.transition, [['B', 'submitted', me, 4], ['C', 'interview', me, 1]], 'A already had this person');
    assert.deepEqual(h.calls.notify, ['2 applications assigned to Recruitment team 2 (you).']);
    assert.equal(bar().hidden, true);
    assert.equal(all().checked, false);
    assert.equal(h.get('[data-part=owner] select').value, me, 'the open application follows');
    assert.equal(h.get('#note-form textarea').value, 'Half a note');

    all().click(); h.get('[data-app-bulk] select').value = '';
    await h.submit('[data-app-bulk]');
    assert.equal(h.calls.transition.length, 2, 'nothing is saved without a choice');
    await assign('unassigned');
    assert.deepEqual(h.calls.transition.slice(2).map(([id, , person]) => [id, person]), [['A', null], ['B', null], ['C', null]]);
    assert.equal(h.calls.notify.at(-1), '3 applications are now unassigned.');
  } finally { h.close(); }

  const saved = [];
  const shared = page({rows: rows.slice(0, 3), adapter: {list: serve(rows), async transition(id, stage, assignee, version) {
    if (id === 'B' && clash) throw Object.assign(new Error('jobs.version_conflict'), {code: 'PT409'});
    saved.push([id, version]);
  }}});
  try {
    await shared.controller.ready;
    clash = true;
    shared.get('[data-app-pick-all]').click();
    shared.get('[data-app-bulk] select').value = colleague;
    await shared.submit('[data-app-bulk]'); await wait();
    assert.match(shared.text('[data-app-bulk] [role=alert]'), /^1 application was not saved\. Someone else made a change/);
    assert.equal(shared.text('[data-app-picked]'), '1 selected', 'only what failed stays ticked');
    assert.equal(shared.get('[data-app-pick=B]').checked, true);
    clash = false; rows[1].version = 9;
    await shared.click('[data-app-stages] [data-stage=submitted]');
    assert.equal(shared.get('[data-app-bulk]').hidden, true, 'another view starts without a selection');
    shared.get('[data-app-pick=B]').click();
    shared.get('[data-app-bulk] select').value = colleague;
    await shared.submit('[data-app-bulk]');
    assert.deepEqual(saved.at(-1), ['B', 9], 'a second try uses the latest version');
  } finally { shared.close(); }
});

test('the address keeps the open application, and closing it on a small screen goes one step back', async () => {
  const h = page();
  const follow = () => h.controller.show(new URL(h.w.location.href).searchParams.get('application') || '');
  h.w.addEventListener('popstate', follow);
  try {
    await h.controller.ready; await h.open('A'); await h.open('B');
    assert.deepEqual(h.calls.routes, [['A', 'replaceState'], ['B', 'replaceState']], 'beside the list, opening adds no steps');
    await h.click('[data-app-action=profile]');
    assert.deepEqual(h.calls.profiles, ['candidate-B']);
    await h.click('[data-app-action=close]');
    assert.equal(h.w.document.activeElement.dataset.id, 'B');

    smallScreen(h);
    const steps = h.w.history.length, back = h.w.history.back.bind(h.w.history);
    let backs = 0;
    h.w.history.back = () => { backs++; back(); };
    await h.open('A');
    assert.equal(h.w.history.length, steps + 1);
    assert.equal(h.w.document.activeElement.id, 'application-name');
    h.type('#note-form textarea', 'Kept while going back');
    await h.click('[data-app-action=next-application]');
    assert.equal(h.text('#application-name'), 'Test Person B');
    assert.equal(h.w.history.length, steps + 1, 'the next application takes the same step');
    h.get('[data-app-action=close]').click(); await h.click('[data-app-action=close]'); await wait(20);
    assert.equal(h.get('.jobs-apps').dataset.open, 'false');
    assert.equal(backs, 1, 'a double tap goes back only once');
    assert.equal(h.w.document.activeElement.dataset.id, 'B', 'back at the row that was open');
    assert.equal(h.calls.list.length, 1, 'the list was still there');
    h.w.history.forward(); await wait(20);
    assert.equal(h.text('#application-name'), 'Test Person B');
    h.w.history.back(); await wait(20);
    await h.open('A');
    assert.equal(h.get('#note-form textarea').value, 'Kept while going back');
    assert.equal(h.calls.confirms, 0);
  } finally { h.close(); }
});

test('keyboard focus stays on the page buttons, and paging stops at the last page', async () => {
  const h = page({total: 41});
  const button = name => h.get(`[data-app-pages] [data-app-action=${name}]`);
  try {
    await h.controller.ready;
    assert.equal(button('previous').disabled, true);
    for (const expected of [2, 3]) {
      button('next').focus(); await h.click('[data-app-pages] [data-app-action=next]');
      assert.equal(h.calls.list.at(-1).page, expected);
    }
    assert.equal(button('next').disabled, true);
    assert.equal(h.w.document.activeElement, button('previous'));
  } finally { h.close(); }
});

test('a save that fails after opening someone else is still reported', async () => {
  let fail;
  const h = page({adapter: {transition: () => new Promise((resolve, reject) => { fail = reject; })}});
  try {
    await h.controller.ready; await h.open('A');
    await h.click('[data-app-action=claim]');
    assert.equal(h.controller.canLeave(), false, 'leaving waits for the save');
    await h.open('B');
    fail(new Error('offline')); await wait();
    assert.deepEqual(h.calls.warnings, ['Your change to Test Person A was not saved. Open it and try again.']);
    assert.equal(h.text('#application-name'), 'Test Person B');
    assert.equal(h.get('#application-detail [role=alert]'), null);
    assert.equal(h.controller.canLeave(), true);
  } finally { h.close(); }
});

test('notes keep a separate draft for each application and protect unsaved text', async () => {
  const h = page();
  const field = () => h.get('#note-form textarea'), button = () => h.get('#note-form button');
  try {
    await h.controller.ready; await h.open('A');
    assert.equal(button().disabled, true);
    h.type('#note-form textarea', 'Draft for A');
    assert.equal(button().disabled, false);
    await h.open('B');
    assert.equal(field().value, '');
    h.type('#note-form textarea', 'Good fit');
    await h.submit('#note-form');
    assert.deepEqual(h.calls.notes, [['B', 'Good fit']]);
    assert.equal(field().value, '');
    assert.match(h.text('.jobs-apps-note-list'), /Good fit.*Recruitment team 2 \(you\)/);
    h.refuseLeaving();
    assert.equal(h.controller.canLeave(), false);
    await h.open('A');
    assert.equal(field().value, 'Draft for A');
    await h.click('[data-app-action=move][data-stage=screening]');
    h.controller.setLanguage('vi');
    assert.equal(field().value, 'Draft for A');
    assert.match(h.text('.jobs-apps-confirm'), /Chuyển Test Person A sang Sàng lọc\?/);
    h.type('#note-form textarea', '');
    const asked = h.calls.confirms;
    assert.equal(h.controller.canLeave(), true);
    assert.equal(h.calls.confirms, asked);
  } finally { h.close(); }
});

test('a clash shows the latest version, and failed reads and saves stay next to their section', async () => {
  let fail = Object.assign(new Error('jobs.version_conflict'), {code: 'PT409'});
  const h = page({rows: [applicant('A')], adapter: {
    async transition() { h.details.get('A').application = applicant('A', {stage: 'interview', version: 4}); throw fail; },
    async addNote() { throw new Error('offline'); }
  }});
  try {
    await h.controller.ready; await h.open('A');
    await h.click('[data-app-action=move][data-stage=screening]');
    await h.click('[data-app-action=confirm-move]');
    assert.match(h.text('[data-part=stage] [role=alert]'), /Someone else updated this application/);
    assert.equal(h.get('.jobs-apps-track [aria-current=step]').textContent, 'Interview');
    assert.equal(h.get('.jobs-apps-confirm'), null);
    assert.deepEqual(h.calls.notify, []);

    fail = Object.assign(new Error('denied'), {code: '42501'});
    await h.choose('[data-part=owner] select', me);
    assert.match(h.text('[data-part=owner] [role=alert]'), /Problem: denied/);
    assert.equal(h.get('[data-part=owner] select').value, '', 'the choice returns to what is saved');
    assert.equal(h.calls.errors.at(-1), fail);
    h.type('#note-form textarea', 'Keep me');
    await h.submit('#note-form');
    assert.match(h.text('[data-part=note-problem]'), /Problem: offline/);
    assert.equal(h.get('#note-form textarea').value, 'Keep me');
  } finally { h.close(); }

  let working = false;
  const broken = page({adapter: {
    list: async () => { if (!working) throw new Error('offline'); return {records: [applicant('A')], total: 1}; },
    detail: async () => { if (!working) throw new Error('offline'); return {application: applicant('A'), events: [], documents: [], notes: []}; }
  }, applicationId: 'A'});
  try {
    await broken.controller.ready; await wait();
    assert.match(broken.text('#applications-list [role=alert]'), /Problem: offline/);
    assert.match(broken.text('#application-detail [role=alert]'), /Problem: offline/);
    working = true;
    await broken.click('[data-app-action=reload]');
    await broken.click('[data-app-action=reopen]');
    assert.equal(broken.all('.jobs-apps-row').length, 1);
    assert.equal(broken.text('#application-name'), 'Test Person A');
  } finally { broken.close(); }
});

test('nothing changes after the page is closed or access ends', async () => {
  let finish, open = true;
  const h = page({allowed: () => open, adapter: {list: () => new Promise(resolve => { finish = resolve; })}});
  open = false;
  finish({records: [applicant('A')], total: 1});
  await h.controller.ready;
  assert.equal(h.get('.jobs-apps-row'), null);
  h.controller.destroy();
  assert.equal(h.root.childElementCount, 0);
  h.w.close();
});

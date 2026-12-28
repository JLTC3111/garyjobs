import test from 'node:test';
import assert from 'node:assert/strict';
import intakeEmail, {deliverIntakeEmails} from '../netlify/functions/intake-email.mjs';

const application = '10000000-0000-4000-8000-000000000009';
const job = (id, kind = 'application', recipient = 'staff@example.test') => ({id, kind, recipient, lease: 'lease-' + id, record_id: application});
const settings = {
  INTAKE_EMAIL_ENABLED: 'true',
  INTAKE_EMAIL_SUPABASE_URL: 'https://abcdefghijklmnopqrst.supabase.co',
  INTAKE_EMAIL_SUPABASE_SECRET_KEY: 'sb_secret_example',
  INTAKE_SMTP_HOST: 'smtp.example.test',
  INTAKE_SMTP_PORT: '587',
  INTAKE_SMTP_USER: 'mailer',
  INTAKE_SMTP_PASSWORD: 'example-password',
  INTAKE_SMTP_FROM: 'notify@example.test',
};

async function runWith(values, fetch) {
  const saved = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith('INTAKE_')));
  const original = globalThis.fetch, {error, warn} = console;
  const clear = () => { for (const name of Object.keys(process.env)) if (name.startsWith('INTAKE_')) delete process.env[name]; };
  clear();
  Object.assign(process.env, values);
  globalThis.fetch = fetch;
  console.error = console.warn = () => {};
  try { return await intakeEmail(); }
  finally {
    clear();
    Object.assign(process.env, saved);
    globalThis.fetch = original;
    Object.assign(console, {error, warn});
  }
}

test('new-application emails settle each lease with its own result and carry no candidate details', async () => {
  const finished = [], messages = [];
  const jobs = [job('1'), {...job('2'), record_id: 'x&view=staff'}, job('3', 'unknown'), job('4', 'application', 'a@example.test,b@example.test')];
  const rpc = async (name, args) => {
    if (name === 'jobs_claim_intake_emails') return jobs;
    assert.equal(name, 'jobs_finish_intake_email');
    finished.push([args.p_id, args.p_lease, args.p_sent]);
    return true;
  };
  const send = async message => {
    messages.push(message);
    if (message.messageId.startsWith('<2@')) throw new Error('refused');
    return {accepted: [message.to.address]};
  };
  assert.deepEqual(await deliverIntakeEmails({rpc, send, from: 'notify@example.test'}), {sent: 1, pending: 3});
  assert.deepEqual(finished.sort(), [['1','lease-1',true], ['2','lease-2',false], ['3','lease-3',false], ['4','lease-4',false]]);
  assert.equal(messages.length, 2, 'unknown kinds and malformed recipients are never sent');
  assert.equal(messages[0].to.address, 'staff@example.test');
  assert.equal(messages[0].messageId, '<1@example.test>', 'a retry must reuse the same message ID');
  assert.equal(messages[0].text, [
    'New teaching job application. Open the staff portal to review it.',
    'Hồ sơ ứng tuyển giảng dạy mới. Mở cổng nhân viên để xem.',
    'https://jobs.garyhome.vn/portal.html?access=staff&view=applications&application=' + application,
  ].join('\n\n'));
  assert.match(messages[1].text, /&view=applications$/, 'an unexpected ID falls back to the list');
});

test('an unacknowledged delivery stays pending and an invalid queue response fails', async () => {
  const send = async () => ({accepted: ['staff@example.test']});
  const rpc = async name => name === 'jobs_claim_intake_emails' ? [job('1')] : false;
  assert.deepEqual(await deliverIntakeEmails({rpc, send, from: 'notify@example.test'}), {sent: 0, pending: 1});
  await assert.rejects(deliverIntakeEmails({rpc: async () => null, send, from: 'notify@example.test'}), /Invalid queue response/);
});

test('the scheduled sender stays off unless enabled and refuses incomplete settings', async () => {
  const none = () => assert.fail('nothing may be requested');
  assert.equal((await runWith({}, none)).status, 204);
  assert.equal((await runWith({...settings, INTAKE_EMAIL_ENABLED: 'false'}, none)).status, 204);
  for (const name of Object.keys(settings).slice(1)) assert.equal((await runWith({...settings, [name]: ''}, none)).status, 503, name);
  assert.equal((await runWith({...settings, INTAKE_SMTP_PORT: '25'}, none)).status, 503);
  assert.equal((await runWith({...settings, INTAKE_EMAIL_SUPABASE_URL: 'https://example.test'}, none)).status, 503);
});

test('the sender reads the queue with either kind of server key and reports a queue failure', async () => {
  for (const [key, authorization] of [['sb_secret_example', null], ['legacy.service.key', 'Bearer legacy.service.key']]) {
    const calls = [];
    const response = await runWith({...settings, INTAKE_EMAIL_SUPABASE_SECRET_KEY: key}, async (url, options) => {
      calls.push([url, options]);
      return Response.json([]);
    });
    assert.deepEqual([response.status, await response.json()], [200, {sent: 0, pending: 0}]);
    assert.equal(calls.length, 1);
    const [url, options] = calls[0], headers = new Headers(options.headers);
    assert.equal(url, settings.INTAKE_EMAIL_SUPABASE_URL + '/rest/v1/rpc/jobs_claim_intake_emails');
    assert.deepEqual([options.method, headers.get('apikey'), headers.get('authorization')], ['POST', key, authorization]);
  }
  assert.equal((await runWith(settings, async () => new Response('', {status: 500}))).status, 503);
});

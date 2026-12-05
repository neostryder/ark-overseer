import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/index.js';
import { createPush, crashMessage, EVENTS, idleMessage, idleNoticeMessage } from '../src/push/push.js';

const KEYS = {
  p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
};
const sub = (id) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: KEYS });

function setup(overrides = {}) {
  const db = openDatabase(':memory:');
  const sent = [];
  const fetchFn = async (url) => (sent.push(url), { ok: true, status: 201 });
  let clock = 1_000_000;
  const push = createPush({ db, fetchFn, now: () => clock, cressetClient: '', ...overrides });
  return { db, push, sent, tick: (ms) => (clock += ms) };
}

test('the key pair is made once and kept', () => {
  const { push, db } = setup();
  const first = push.publicKey();
  assert.equal(first.length, 87);
  assert.equal(setup({ db }).push.publicKey(), first);
});

test('a device subscribes, changes its alert types, and unsubscribes', () => {
  const { push } = setup();
  assert.equal(push.state(sub('a').endpoint), null);
  assert.deepEqual(push.subscribe(sub('a'), undefined, undefined), { events: EVENTS });
  assert.deepEqual(push.subscribe(sub('a'), ['build'], undefined), { events: ['build'] });
  assert.deepEqual(push.state(sub('a').endpoint), { events: ['build'] });
  assert.equal(push.unsubscribe(sub('a').endpoint), true);
  assert.equal(push.unsubscribe(sub('a').endpoint), false);
});

test('a subscription to anything but a browser push service is refused', () => {
  const { push } = setup();
  assert.throws(() => push.subscribe({ endpoint: 'https://evil.example/x', keys: KEYS }), /cannot use/);
  assert.throws(
    () => push.subscribe({ endpoint: sub('a').endpoint, keys: { p256dh: 'AAAA', auth: 'BB' } }),
    /cannot use/,
  );
  assert.throws(() => push.subscribe(sub('a'), ['nonsense']), /alert types/);
});

test('an alert goes only to the devices that asked for that type', async () => {
  const { push, sent } = setup();
  push.subscribe(sub('crashes'), ['crash']);
  push.subscribe(sub('builds'), ['build']);
  push.subscribe(sub('muted'), []);
  const result = await push.notifyBuilds([{ branch: 'public', buildId: '1' }]);
  assert.deepEqual(result, { devices: 1, delivered: 1 });
  assert.deepEqual(sent, [sub('builds').endpoint]);
});

test('a server that keeps crashing sends one alert in the quiet period', async () => {
  const { push, sent, tick } = setup();
  push.subscribe(sub('a'), ['crash']);
  await push.notifyCrash({ id: 1, name: 'Neo Olympus' }, 'exit');
  await push.notifyCrash({ id: 1, name: 'Neo Olympus' }, 'exit');
  assert.equal(sent.length, 1);
  await push.notifyCrash({ id: 2, name: 'Other' }, 'exit');
  assert.equal(sent.length, 2);
  tick(11 * 60 * 1000);
  await push.notifyCrash({ id: 1, name: 'Neo Olympus' }, 'crash loop');
  assert.equal(sent.length, 3);
});

test('Cresset acknowledges a private-text-free crash receipt or falls back to one browser push', async () => {
  const receipts = [];
  let status = 200;
  let asked = 0;
  const detail = () => (asked++, 'local hook detail');
  const { push, sent, tick } = setup({
    cressetClient: 'stub',
    loadCresset: async () => ({
      loadConfig: () => ({ senders: { 'ark-overseer-crashes': { mode: 'both' } } }),
      senderConfig: () => ({ url: 'https://cresset.example.test' }),
      getToken: () => 'stub',
      buildEvent: (event) => event,
      httpPost: async (_url, _path, _token, event) => {
        receipts.push({ event, sent: sent.length });
        return { status };
      },
    }),
  });
  push.subscribe(sub('a'), ['crash']);
  const server = { id: 1, name: 'Neo' };
  const delivery = await push.notifyCrash(server, 'exit', { detail });
  assert.deepEqual(delivery, { devices: 0, delivered: 0 });
  assert.equal(sent.length, 0);
  assert.equal(asked, 0);
  assert.deepEqual(receipts[0], {
    sent: 0,
    event: {
      title: 'ARK server crash',
      description: 'It crashed.',
      class: 'server-crash',
      category: 'health',
      severity: 2,
      fingerprint: 'ark-server-crash:1:1000000',
    },
  });
  status = 503;
  tick(11 * 60 * 1000);
  assert.deepEqual(await push.notifyCrash(server, 'exit', { detail }), { devices: 1, delivered: 1 });
  await push.notifyCrash(server, 'exit', { detail });
  assert.equal(sent.length, 1);
  assert.equal(asked, 1);
  assert.equal(receipts.length, 2);
  assert.equal(receipts[1].sent, 0);
  assert.notEqual(receipts[0].event.fingerprint, receipts[1].event.fingerprint);
});

test('the crash alert text carries the detail line when there is one', () => {
  const server = { id: 3, name: 'Neo' };
  assert.equal(crashMessage(server, 'exit').body, 'It crashed.');
  assert.equal(crashMessage(server, 'exit', 'Mod conflict.').body, 'It crashed. Mod conflict.');
  assert.match(crashMessage(server, 'crash loop', 'Mod conflict.').body, /stopped restarting it\. Mod conflict\.$/);
  assert.equal(crashMessage(server, 'exit').tag, 'crash-3');
});

test('only a crash alert that will be sent asks for the detail', async () => {
  const { push, sent } = setup();
  push.subscribe(sub('a'), ['crash']);
  let asked = 0;
  const detail = async () => (asked++, 'x');
  await push.notifyCrash({ id: 1, name: 'Neo' }, 'exit', { detail });
  await push.notifyCrash({ id: 1, name: 'Neo' }, 'exit', { detail });
  assert.equal(asked, 1);
  assert.equal(sent.length, 1);
});

test('a detail that fails or returns nothing leaves the alert as it was', async () => {
  const { push, sent } = setup();
  push.subscribe(sub('a'), ['crash']);
  await push.notifyCrash({ id: 1, name: 'A' }, 'exit', {
    detail: async () => {
      throw new Error('hook broke');
    },
  });
  await push.notifyCrash({ id: 2, name: 'B' }, 'exit', { detail: () => null });
  assert.equal(sent.length, 2);
});

test('a subscription the push service no longer knows is forgotten', async () => {
  const gone = async () => ({ ok: false, status: 410 });
  const { push } = setup({ fetchFn: gone });
  push.subscribe(sub('a'), ['crash']);
  const result = await push.notifyCrash({ id: 1, name: 'x' }, 'exit');
  assert.deepEqual(result, { devices: 1, delivered: 0 });
  assert.equal(push.state(sub('a').endpoint), null);
});

test('a failing push service is logged and does not stop the other devices', async () => {
  const logged = [];
  const fetchFn = async (url) => {
    if (url.endsWith('/bad')) throw new Error('network down');
    return { ok: true, status: 201 };
  };
  const { push } = setup({ fetchFn, log: (line) => logged.push(line) });
  push.subscribe(sub('bad'), ['crash']);
  push.subscribe(sub('good'), ['crash']);
  const result = await push.notifyCrash({ id: 1, name: 'x' }, 'exit');
  assert.deepEqual(result, { devices: 2, delivered: 1 });
  assert.match(logged.join('\n'), /network down/);
});

test('the test alert reaches a subscribed device and refuses an unknown one', async () => {
  const { push, sent } = setup();
  push.subscribe(sub('a'), []);
  assert.deepEqual(await push.test(sub('a').endpoint), { delivered: true });
  assert.equal(sent.length, 1);
  await assert.rejects(() => push.test(sub('zzz').endpoint), /not subscribed/);
});

test('the empty-server alert has two buttons that agree with the time, and a notice replaces it', () => {
  const server = { id: 4, name: 'Neo Olympus' };
  const prompt = idleMessage(server, 'Neo Olympus is still running and nobody has been connected for 5 minutes.', {
    value: 1,
    unit: 'hour',
  });
  assert.deepEqual(prompt.actions, [
    { action: 'shutdown', title: 'Save and shut down now' },
    { action: 'extend', title: 'Leave it 1 hour' },
  ]);
  assert.match(prompt.body, /leave it running for 1 hour more and it shuts down then if nobody is on\.$/);
  assert.equal(prompt.tag, 'idle-4');
  assert.deepEqual(prompt.idle, { serverId: 4, extend: { value: 1, unit: 'hour' } });
  assert.match(idleMessage(server, 'x', { value: 3, unit: 'hour' }).actions[1].title, /^Leave it 3 hours$/);
  const notice = idleNoticeMessage(server, 'Neo Olympus was saved and shut down (nobody answered).');
  assert.equal(notice.tag, prompt.tag);
  assert.equal(notice.actions, undefined);
});

test('the empty-server alert goes only to devices that asked for it', async () => {
  const { push, sent } = setup();
  push.subscribe(sub('idle'), ['idle']);
  push.subscribe(sub('builds'), ['build']);
  const result = await push.notifyIdle({ id: 4, name: 'Neo Olympus' }, 'Idle.', { value: 1, unit: 'hour' });
  assert.deepEqual(result, { devices: 1, delivered: 1 });
  await push.notifyIdleNotice({ id: 4, name: 'Neo Olympus' }, 'Done.');
  assert.deepEqual(sent, [sub('idle').endpoint, sub('idle').endpoint]);
});

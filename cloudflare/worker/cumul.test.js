import test from 'node:test';
import assert from 'node:assert/strict';
import { StateHub } from './index.js';

const DAY = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });

function makeDoState() {
  const values = new Map();
  const rows = new Map();
  const pending = [];
  const sql = {
    exec(statement, ...args) {
      const q = statement.toUpperCase();
      if (q.startsWith('CREATE')) return { toArray: () => [] };
      if (q.startsWith('INSERT')) {
        rows.set(args[0], args[1]);
        return { toArray: () => [] };
      }
      if (q.startsWith('SELECT V FROM KV WHERE K = ?')) {
        const value = rows.get(args[0]);
        return { toArray: () => value == null ? [] : [{ v: value }] };
      }
      if (q.startsWith('DELETE')) {
        rows.delete(args[0]);
        return { toArray: () => [] };
      }
      throw new Error(`SQL non simulé: ${statement}`);
    },
  };
  return {
    values,
    rows,
    sql,
    storage: {
      sql,
      async get(key) { return values.has(key) ? values.get(key) : null; },
      async put(key, value) { values.set(key, JSON.parse(JSON.stringify(value))); },
    },
    blockConcurrencyWhile(fn) { return fn(); },
    getWebSockets() { return []; },
    acceptWebSocket() {},
    waitUntil(promise) { pending.push(Promise.resolve(promise)); },
    async flush() { await Promise.all(pending.splice(0)); },
  };
}

function makeHub(doState) {
  const env = { STATE_KV: { async get() { return null; } } };
  return new StateHub(doState, env);
}

async function call(hub, method, path, body, headers = {}) {
  const response = await hub.fetch(new Request(`https://hub${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : null };
}

function internal(day, savedAt, offered = 100) {
  return {
    date: day,
    saved_at: savedAt,
    last_snap_cre_idx: 1,
    current_cumuls: { HYPER: { offered, answered: offered - 10, answered_lt60: offered - 20, sla: 95, dmt_actual: 400 } },
    snapshots: { HYPER: [
      { idx: 0, ts: `${day}T08:00:00+01:00`, offered: 10, answered: 9, answered_lt60: 9 },
      { idx: 1, ts: `${day}T09:00:00+01:00`, offered: 50, answered: 45, answered_lt60: 40 },
    ] },
    manual: { HYPER: { 0: { offered: 21 } } },
  };
}

function mail(day) {
  return {
    day,
    buckets: {
      8: { backlog: 2, recu: 10, trait: 9 },
      9: { backlog: 1, recu: 20, trait: 18 },
    },
  };
}

test('push partiel et redémarrage conservent les cumuls appels et mails', async () => {
  const doState = makeDoState();
  const day = DAY;
  const hub = makeHub(doState);
  const full = await call(hub, 'POST', '/push', {
    agents: [{ agentNumber: '1' }],
    flash_qs_internal: internal(day, `${day}T10:00:00+01:00`),
    mail_hist: mail(day),
    mail_manual: { day, data: { 8: { recu: 12 } } },
  });
  assert.equal(full.response.status, 200);
  await doState.flush();
  const partial = await call(hub, 'POST', '/push', { agents: [{ agentNumber: '2' }], server_ts: 2 }, { 'X-Partial': '1' });
  assert.equal(partial.response.status, 200);
  const state = await call(hub, 'GET', '/state');
  assert.equal(state.body.flash_qs_internal.manual.HYPER[0].offered, 21);
  assert.equal(state.body.flash_qs_internal.current_cumuls.HYPER.offered, 100);
  assert.equal(state.body.mail_hist_raw.buckets[8].recu, 10);
  assert.equal(state.body.mail_hist.buckets[8].recu, 12);
  assert.deepEqual(state.body.mail_hist.buckets[8].manual, ['recu']);
  const restarted = makeHub(doState);
  const restored = await call(restarted, 'GET', '/cumul_state');
  assert.equal(restored.body.flash_qs_internal.snapshots.HYPER.length, 2);
  assert.equal(restored.body.flash_qs_internal.manual.HYPER[0].offered, 21);
  assert.equal(restored.body.mail_hist_raw.buckets[9].trait, 18);
  assert.equal(restored.body.mail_hist.buckets[8].recu, 12);
});

test('effacements et reset ne sont pas ressuscités par un collector ancien', async () => {
  const doState = makeDoState();
  const day = DAY;
  const hub = makeHub(doState);
  await call(hub, 'POST', '/push', {
    flash_qs_internal: internal(day, `${day}T10:00:00+01:00`),
    mail_hist: mail(day),
    mail_manual: { day, data: {} },
  });
  await call(hub, 'POST', '/op', { op: 'set', comp: 'HYPER', creneau_idx: 0, field: 'offered', value: 99 });
  let state = await call(hub, 'GET', '/state');
  assert.equal(state.body.flash_qs_internal.manual.HYPER[0].offered, 99);
  await call(hub, 'POST', '/op', { op: 'clear', comp: 'HYPER', creneau_idx: 0, field: 'offered' });
  await call(hub, 'POST', '/push', { flash_qs_internal: internal(day, `${day}T09:00:00+01:00`) });
  state = await call(hub, 'GET', '/state');
  assert.deepEqual(state.body.flash_qs_internal.manual, {});
  await call(hub, 'POST', '/op', { op: 'clear_all' });
  state = await call(hub, 'GET', '/state');
  assert.deepEqual(state.body.flash_qs_manual.data, {});
  await call(hub, 'POST', '/op', { op: 'mail_set', hour: 9, field: 'trait', value: 30 });
  state = await call(hub, 'GET', '/state');
  assert.equal(state.body.mail_hist.buckets[9].trait, 30);
  assert.equal(state.body.mail_hist_raw.buckets[9].trait, 18);
  await call(hub, 'POST', '/op', { op: 'mail_clear', hour: 9, field: 'trait' });
  await call(hub, 'POST', '/push', {
    mail_hist: { day, buckets: { 9: { backlog: 1, recu: 20, trait: 30, manual: ['trait'] } } },
  });
  state = await call(hub, 'GET', '/state');
  assert.equal(state.body.mail_hist.buckets[9].trait, 18);
  assert.deepEqual(state.body.mail_hist.buckets[9].manual, undefined);
  await call(hub, 'POST', '/op', { op: 'reset_all' });
  const resetState = await call(hub, 'GET', '/state');
  const resetToken = resetState.body.flash_qs_reset.token;
  await call(hub, 'POST', '/push', { flash_qs_internal: internal(day, `${day}T08:00:00+01:00`, 500) });
  await call(hub, 'POST', '/push', { flash_qs_internal: internal(day, new Date(Date.now() + 1000).toISOString(), 500) });
  state = await call(hub, 'GET', '/state');
  assert.deepEqual(state.body.flash_qs_internal.current_cumuls, {});
  assert.deepEqual(state.body.flash_qs_internal.snapshots, {});
  assert.deepEqual(state.body.flash_qs_internal.manual, {});
  const fresh = internal(day, new Date(Date.now() + 2000).toISOString(), 120);
  fresh.reset_token = resetToken;
  await call(hub, 'POST', '/push', { flash_qs_internal: fresh });
  state = await call(hub, 'GET', '/state');
  assert.equal(state.body.flash_qs_internal.current_cumuls.HYPER.offered, 120);
  const restarted = makeHub(doState);
  const restored = await call(restarted, 'GET', '/cumul_state');
  assert.equal(restored.body.flash_qs_internal.current_cumuls.HYPER.offered, 120);
  assert.equal(restored.body.mail_hist_raw.buckets[9].trait, 18);
});

test('l’ancien historique mail avec overrides est migré sans les perdre', async () => {
  const doState = makeDoState();
  doState.values.set('mail_hist', {
    day: DAY,
    buckets: { 8: { backlog: 1, recu: 12, trait: 9, manual: ['recu'] } },
  });
  const hub = makeHub(doState);
  const state = await call(hub, 'GET', '/cumul_state');
  assert.equal(state.body.mail_manual.data[8].recu, 12);
  assert.equal(state.body.mail_hist_raw.buckets[8].recu, 12);
  assert.equal(state.body.mail_hist_raw.buckets[8].manual, undefined);
  assert.equal(state.body.mail_hist.buckets[8].recu, 12);
  assert.deepEqual(state.body.mail_hist.buckets[8].manual, ['recu']);
});

test('une saisie du nouveau jour ne reutilise pas les snapshots ou overrides précédents', async () => {
  const doState = makeDoState();
  const hub = makeHub(doState);
  const oldDay = new Date(Date.now() - 2 * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
  await call(hub, 'POST', '/push', {
    flash_qs_internal: internal(oldDay, `${oldDay}T10:00:00+01:00`),
    mail_hist: mail(oldDay),
    mail_manual: { day: oldDay, data: { 8: { recu: 99 } } },
  });
  await call(hub, 'POST', '/op', { op: 'set', comp: 'HYPER', creneau_idx: 0, field: 'offered', value: 17 });
  await call(hub, 'POST', '/op', { op: 'mail_set', hour: 8, field: 'recu', value: 23 });
  const state = await call(hub, 'GET', '/state');
  assert.equal(state.body.flash_qs_internal.date, DAY);
  assert.deepEqual(state.body.flash_qs_internal.snapshots, {});
  assert.deepEqual(state.body.flash_qs_internal.current_cumuls, {});
  assert.equal(state.body.flash_qs_internal.manual.HYPER[0].offered, 17);
  assert.equal(state.body.mail_hist_raw.day, DAY);
  assert.deepEqual(state.body.mail_hist_raw.buckets, {});
  assert.equal(state.body.mail_hist.buckets[8].recu, 23);
});

test('deux instances successives restaurent le même état sans push partiel', async () => {
  const doState = makeDoState();
  const day = DAY;
  const first = makeHub(doState);
  await call(first, 'POST', '/push', {
    flash_qs_internal: internal(day, `${day}T10:00:00+01:00`),
    mail_hist: mail(day),
    mail_manual: { day, data: { 8: { trait: 11 } } },
  });
  await doState.flush();
  const second = makeHub(doState);
  const secondState = await call(second, 'GET', '/cumul_state');
  assert.equal(secondState.body.flash_qs_internal.current_cumuls.HYPER.offered, 100);
  assert.equal(secondState.body.mail_hist.buckets[8].trait, 11);
  await call(second, 'POST', '/push', { agents: [{ agentNumber: '3' }] }, { 'X-Partial': '1' });
  const third = makeHub(doState);
  const thirdState = await call(third, 'GET', '/cumul_state');
  assert.equal(thirdState.body.flash_qs_internal.current_cumuls.HYPER.offered, 100);
  assert.equal(thirdState.body.mail_hist_raw.buckets[8].recu, 10);
  assert.equal(thirdState.body.mail_hist.buckets[8].trait, 11);
});

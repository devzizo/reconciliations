import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer } from '../helpers/server.js';
import { fakeReader, photograph, TABUK_FORM } from '../helpers/flow.js';
import { DOCUMENT_SYSTEM_PROMPT } from '../../src/services/documentReader.js';

const KEY = 'owner-secret-key-123456';
const reader = fakeReader();
const counter = { provider: 'test-ai', calls: [], async analyze(images, prompts) { this.calls.push({ images: images.length, prompts }); return { status: 'completed', model: prompts.model, counts: { note_100: 2 }, issues: [], serials: [] }; } };
let srv;
before(async () => { srv = await startTestServer({ documentReader: reader, cashCounter: counter, adminKey: KEY }); });
after(() => srv.close());
const as = (key = KEY) => ({ headers: { 'X-Admin-Key': key } });

test('admin is switched off without a key, and refuses wrong keys', async () => {
  const off = await startTestServer();
  try { assert.equal((await off.call('GET', '/api/admin/settings', as('x'))).data.error.code, 'ADMIN_DISABLED'); } finally { await off.close(); }
  const bad = await srv.call('GET', '/api/admin/settings', as('wrong'));
  assert.equal(bad.status, 401);
  assert.equal(bad.data.error.message, 'مفتاح الإدارة غير صحيح.');
  assert.equal((await srv.call('GET', '/api/admin/settings')).status, 401);
});

test('lists every prompt with its default', async () => {
  const r = await srv.call('GET', '/api/admin/settings', as());
  const keys = r.data.settings.map((s) => s.key);
  assert.deepEqual(keys, ['ai.model', 'ai.effort', 'prompt.documents.system', 'prompt.daily_closing_form', 'prompt.z_report', 'prompt.bank_settlement', 'prompt.expense_invoice', 'prompt.cash.system']);
  const sys = r.data.settings.find((s) => s.key === 'prompt.documents.system');
  assert.equal(sys.value, DOCUMENT_SYSTEM_PROMPT);
  assert.equal(sys.isDefault, true);
  assert.ok(r.data.settings.find((s) => s.key === 'prompt.daily_closing_form').fields.amounts.gross_sales);
});

test('a saved prompt is used for the very next photo — no redeploy; history and reset work', async () => {
  const mine = 'اقرأ اليومية بعناية. الشرطة تعني صفر.';
  assert.equal((await srv.call('PUT', '/api/admin/settings/prompt.daily_closing_form', { ...as(), json: { value: mine } })).status, 200);
  await srv.call('PUT', '/api/admin/settings/ai.effort', { ...as(), json: { value: 'max' } });
  reader.next('daily_closing_form', TABUK_FORM);
  await photograph(srv, 'daily_closing_form');
  const used = reader.calls.at(-1).prompts;
  assert.equal(used.instructions, mine);
  assert.equal(used.system, DOCUMENT_SYSTEM_PROMPT);
  assert.equal(used.effort, 'max');
  assert.equal(used.model, 'claude-opus-5-5');

  // Reset → back to the default; both changes are in the history.
  await srv.call('PUT', '/api/admin/settings/prompt.daily_closing_form', { ...as(), json: { value: null } });
  const h = (await srv.call('GET', '/api/admin/settings/prompt.daily_closing_form/history', as())).data.history;
  assert.deepEqual(h.map((x) => x.value), [null, mine]);
  const list = (await srv.call('GET', '/api/admin/settings', as())).data.settings;
  assert.equal(list.find((s) => s.key === 'prompt.daily_closing_form').isDefault, true);
});

test('validation', async () => {
  assert.equal((await srv.call('PUT', '/api/admin/settings/ai.model', { ...as(), json: { value: 'gpt-x' } })).status, 400);
  assert.equal((await srv.call('PUT', '/api/admin/settings/nope', { ...as(), json: { value: 'x' } })).status, 400);
  assert.equal((await srv.call('PUT', '/api/admin/settings/prompt.z_report', { ...as(), json: { value: 'x'.repeat(20_001) } })).status, 400);
});

test('test a draft on an existing photo without saving it', async () => {
  reader.next('daily_closing_form', { ...TABUK_FORM, extras: { ...TABUK_FORM.extras, date: '2026-11-10' } });
  const m = (await photograph(srv, 'daily_closing_form')).data;
  const caps = (await srv.call('GET', `/api/admin/matches/${m.number}/captures`, as())).data;
  assert.equal(caps.match.number, m.number);
  const formCapture = caps.captures.find((c) => c.kind === 'daily_closing_form');
  reader.next('daily_closing_form', TABUK_FORM);
  const r = await srv.call('POST', '/api/admin/test', { ...as(), json: { captureId: formCapture.id, draft: { instructions: 'تجربة' } } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(reader.calls.at(-1).prompts.instructions, 'تجربة');
  assert.equal(r.data.result.fields.net_sales, 456700);
  // Nothing saved.
  const list = (await srv.call('GET', '/api/admin/settings', as())).data.settings;
  assert.equal(list.find((s) => s.key === 'prompt.daily_closing_form').isDefault, true);
  // The admin can view the photo itself.
  assert.equal((await fetch(`${srv.base}/api/admin/captures/${formCapture.id}`, as())).headers.get('content-type'), 'image/jpeg');

  // Cash: all photos of that cash session are read together with the cash prompt.
  await photograph(srv, 'cash', { publicId: m.publicId, editToken: m.editToken, frames: 2 });
  const cashCap = (await srv.call('GET', `/api/admin/matches/${m.number}/captures`, as())).data.captures.find((c) => c.kind === 'cash');
  const c = await srv.call('POST', '/api/admin/test', { ...as(), json: { captureId: cashCap.id, draft: { system: 'عدّ بعناية', model: 'claude-sonnet-5-5' } } });
  assert.equal(c.data.result.totalHalalas, 20000);
  assert.deepEqual(counter.calls.at(-1), { images: 2, prompts: { model: 'claude-sonnet-5-5', effort: 'max', system: 'عدّ بعناية' } });
});

test('lists complete and incomplete reconciliations with what is missing, and failed attempts with the reason', async () => {
  // An incomplete one…
  reader.next('daily_closing_form', { ...TABUK_FORM, extras: { ...TABUK_FORM.extras, date: '2026-11-03' } });
  const open = (await photograph(srv, 'daily_closing_form')).data;
  // …a failed attempt (header unreadable)…
  reader.next('daily_closing_form', { fields: TABUK_FORM.fields, extras: { branch: 'تبوك', date: null } });
  await photograph(srv, 'daily_closing_form');
  // …a duplicate day from another phone…
  reader.next('daily_closing_form', { ...TABUK_FORM, extras: { ...TABUK_FORM.extras, date: '2026-11-03' } });
  await photograph(srv, 'daily_closing_form');
  // …and a Z report that could not be read, inside the open reconciliation.
  reader.next('z_report', { status: 'failed', fields: {}, issues: ['الصورة مقصوصة.'] });
  await photograph(srv, 'z_report', { publicId: open.publicId, editToken: open.editToken });

  const all = (await srv.call('GET', '/api/admin/matches', as())).data;
  assert.ok(all.counts.total >= 1);
  const row = all.matches.find((m) => m.number === open.number);
  assert.equal(row.status, 'open');
  assert.equal(row.publicId, open.publicId, 'link for the "view" button');
  assert.deepEqual(row.documents.map((d) => [d.kind, d.done]), [['daily_closing_form', true], ['z_report', false], ['bank_settlement', false], ['expense_invoice', false], ['cash', false]]);
  assert.equal(row.rejectedPhotos, 1);
  assert.ok((await srv.call('GET', '/api/admin/matches?filter=submitted', as())).data.matches.every((m) => m.status === 'submitted'));
  assert.deepEqual((await srv.call('GET', `/api/admin/matches?number=${open.number}`, as())).data.matches.map((m) => m.number), [open.number]);

  const { attempts } = (await srv.call('GET', '/api/admin/attempts', as())).data;
  const reasons = attempts.map((a) => a.reason);
  assert.ok(reasons.some((r) => /تعذّر قراءة التاريخ/.test(r)));
  assert.ok(reasons.some((r) => new RegExp(`توجد مطابقة رقم ${open.number}`).test(r)));
  const z = attempts.find((a) => a.kind === 'z_report');
  assert.equal(z.match.number, open.number);
  assert.equal(z.reason, 'الصورة مقصوصة.');
  assert.ok(z.captureId, 'the photo can be viewed');
  assert.equal((await fetch(`${srv.base}/api/admin/captures/${z.captureId}`, as())).status, 200);
  // Photos taken but never sent for reading are attempts too.
  const s2 = (await srv.call('POST', '/api/camera/sessions', { json: { kind: 'daily_closing_form' } })).data;
  const { liveFrameJpeg } = await import('../helpers/jpeg.js');
  await srv.call('POST', `/api/camera/sessions/${s2.sessionId}/captures`, { body: liveFrameJpeg(), headers: { 'Content-Type': 'image/jpeg', 'X-Capture-Token': s2.captureToken } });
  const notSent = (await srv.call('GET', '/api/admin/attempts', as())).data.attempts.find((a) => a.sessionId === s2.sessionId);
  assert.equal(notSent.outcome, 'not_sent');
  // Not visible without the admin key.
  assert.equal((await srv.call('GET', '/api/admin/attempts')).status, 401);
});

test('repeated wrong keys are blocked for 15 minutes', async () => {
  for (let i = 0; i < 10; i++) await srv.call('GET', '/api/admin/settings', as(`bad-${i}`));
  const r = await srv.call('GET', '/api/admin/settings', as());
  assert.equal(r.status, 429);
});

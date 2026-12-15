import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startTestServer } from '../helpers/server.js';
import { fakeReader, photograph, TABUK_FORM, TABUK_Z, TABUK_BANK } from '../helpers/flow.js';

const KEY = 'mcp-test-key-1234567890';
const reader = fakeReader();
const counter = { provider: 'test-ai', async analyze() { return { status: 'completed', model: 'm', counts: { note_500: 1, note_100: 1, note_50: 1, note_10: 2 }, issues: [], serials: [] }; } };
let srv;
let approved;
let open;

async function connect({ key = KEY, viaPath = false } = {}) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const url = new URL(viaPath ? `${srv.base}/mcp/${key}` : `${srv.base}/mcp`);
  await client.connect(new StreamableHTTPClientTransport(url, viaPath ? {} : { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return client;
}

before(async () => {
  srv = await startTestServer({ documentReader: reader, cashCounter: counter, mcpKey: KEY });
  // One approved (unmatched: expense 15 vs 20) and one incomplete reconciliation.
  reader.next('daily_closing_form', TABUK_FORM);
  approved = (await photograph(srv, 'daily_closing_form')).data;
  const a = { publicId: approved.publicId, editToken: approved.editToken };
  reader.next('z_report', TABUK_Z); await photograph(srv, 'z_report', a);
  reader.next('bank_settlement', TABUK_BANK); await photograph(srv, 'bank_settlement', a);
  reader.next('expense_invoice', { fields: { amount: 1500 }, extras: { vendor: 'بقالة' } }); await photograph(srv, 'expense_invoice', a);
  const c = (await photograph(srv, 'cash', a)).data.detail;
  await srv.call('POST', `/api/matches/${approved.publicId}/cash/confirm`, { editToken: approved.editToken, json: { readingId: c.cash.pending.readingId, confirmed: true } });
  await srv.call('POST', `/api/matches/${approved.publicId}/submit`, { editToken: approved.editToken });
  reader.next('daily_closing_form', { ...TABUK_FORM, extras: { ...TABUK_FORM.extras, branch: 'نجران', date: '2026-11-20' } });
  open = (await photograph(srv, 'daily_closing_form')).data;
  reader.next('daily_closing_form', { fields: TABUK_FORM.fields, extras: { branch: 'تبوك', date: null } });
  await photograph(srv, 'daily_closing_form'); // a failed attempt
});
after(() => srv.close());

test('refuses a missing or wrong key; off without MCP_KEY', async () => {
  const noKey = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noKey.status, 401);
  await assert.rejects(connect({ key: 'wrong' }));
  const off = await startTestServer();
  try { assert.equal((await fetch(`${off.base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer x' } })).status, 503); } finally { await off.close(); }
});

test('lists the read-only tools (header key and URL key both work)', async () => {
  for (const viaPath of [false, true]) {
    const client = await connect({ viaPath });
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['recon_get_reconciliation', 'recon_list_branches', 'recon_list_failed_attempts', 'recon_list_reconciliations', 'recon_summary']);
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false));
    await client.close();
  }
});

test('recon_list_reconciliations: filters and links', async () => {
  const client = await connect();
  const all = await client.callTool({ name: 'recon_list_reconciliations', arguments: { response_format: 'json' } });
  assert.equal(all.structuredContent.total, 2);
  const unmatched = (await client.callTool({ name: 'recon_list_reconciliations', arguments: { result: 'unmatched', response_format: 'json' } })).structuredContent;
  assert.deepEqual(unmatched.reconciliations.map((r) => r.number), [approved.number]);
  assert.equal(unmatched.reconciliations[0].link, `${srv.base}/m/${approved.publicId}`);
  assert.equal(unmatched.reconciliations[0].unmatched_checks, 1);
  const openRow = all.structuredContent.reconciliations.find((r) => r.status === 'open');
  assert.equal(openRow.unmatched_checks, null, 'incomplete: not computed in the list');
    const najran = (await client.callTool({ name: 'recon_list_reconciliations', arguments: { branch: 'فرع نجران', response_format: 'json' } })).structuredContent;
  assert.deepEqual(najran.reconciliations.map((r) => [r.number, r.status]), [[open.number, 'open']]);
  const md = await client.callTool({ name: 'recon_list_reconciliations', arguments: { status: 'open' } });
  assert.match(md.content[0].text, /#\d+.*نجران.*غير مكتملة/);
  const unknown = await client.callTool({ name: 'recon_list_reconciliations', arguments: { branch: 'الدمام' } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /recon_list_branches/);
  const page = (await client.callTool({ name: 'recon_list_reconciliations', arguments: { limit: 1, response_format: 'json' } })).structuredContent;
  assert.equal(page.has_more, true);
  assert.equal(page.next_offset, 1);
  await client.close();
});

test('recon_get_reconciliation: figures, checks with differences, notes', async () => {
  const client = await connect();
  const d = (await client.callTool({ name: 'recon_get_reconciliation', arguments: { number: approved.number, response_format: 'json' } })).structuredContent;
  assert.equal(d.branch, 'تبوك', '"فرع تبوك" on the form is the existing branch تبوك');
  assert.equal(d.status_ar, 'غير مطابقة');
  assert.equal(d.documents.daily_closing_form.values['صافي المبيعات'], 4567);
  const exp = d.checks.find((c) => !c.matched);
  assert.equal(exp.difference_sar, -5);
  assert.equal(d.cash_counted_sar, 670);
  assert.equal(d.notes_on_form, 'إيداع كاش الصندوق 4750 ريال');
  const md = await client.callTool({ name: 'recon_get_reconciliation', arguments: { number: approved.number } });
  assert.match(md.content[0].text, /غير مطابق \(1\)[\s\S]*الفرق -5\.00 ريال/);
  const missing = await client.callTool({ name: 'recon_get_reconciliation', arguments: { number: 999999 } });
  assert.equal(missing.isError, true);
  const bad = await client.callTool({ name: 'recon_get_reconciliation', arguments: { number: 'x' } });
  assert.equal(bad.isError, true, 'invalid arguments come back as a tool error');
  await client.close();
});

test('recon_summary, recon_list_failed_attempts, recon_list_branches', async () => {
  const client = await connect();
  const s = (await client.callTool({ name: 'recon_summary', arguments: { date_from: '2026-11-01', date_to: '2026-11-30', response_format: 'json' } })).structuredContent;
  const tabuk = s.branches.find((b) => b.branch === 'تبوك');
  assert.deepEqual([tabuk.reconciliations, tabuk.approved, tabuk.unmatched, tabuk.net_sales_sar, tabuk.cash_counted_sar, tabuk.cash_difference_sar, tabuk.net_sales_missing_days], [1, 1, 1, 4567, 670, 0, 0]);
  assert.equal(s.branches.find((b) => b.branch === 'نجران').cash_counted_sar, null, 'not counted = null, not 0');
  assert.equal(s.branches.find((b) => b.branch === 'نجران').incomplete, 1);
  const f = (await client.callTool({ name: 'recon_list_failed_attempts', arguments: { response_format: 'json' } })).structuredContent;
  assert.ok(f.attempts.some((x) => /تعذّر قراءة التاريخ/.test(x.reason)));
  const b = await client.callTool({ name: 'recon_list_branches', arguments: {} });
  assert.match(b.content[0].text, /تبوك/);
  await client.close();
});

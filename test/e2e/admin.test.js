// Browser test of the owner's admin page: sign in with the key, edit a prompt, test it on a photo, save.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startTestServer } from '../helpers/server.js';
import { fakeReader, photograph, TABUK_FORM } from '../helpers/flow.js';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { /* skipped below */ }
const skip = !chromium && 'playwright not installed';
const KEY = 'owner-secret-key-123456';
const reader = fakeReader();
let srv;
let browser;
before(async () => {
  if (!chromium) return;
  srv = await startTestServer({ documentReader: reader, adminKey: KEY });
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await srv?.close(); });

test('owner edits, tests and saves a prompt from /admin', { skip }, async () => {
  reader.next('daily_closing_form', TABUK_FORM);
  const m = (await photograph(srv, 'daily_closing_form')).data;
  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${srv.base}/admin`);
  await page.fill('input[type=password]', 'wrong');
  await page.click('button[type=submit]');
  await page.waitForSelector('text=مفتاح الإدارة غير صحيح.');
  await page.fill('input[type=password]', KEY);
  await page.click('button[type=submit]');
  // Opens on the reconciliations tab: the one just made is listed with a "view" button.
  await page.waitForSelector('[data-testid=admin-match]');
  assert.match(await page.textContent('[data-testid=admin-match]'), new RegExp(`#${m.number}.*غير مكتملة`, 's'));
  assert.equal(await page.getAttribute('[data-testid=view-match]', 'href'), `/m/${m.publicId}`);
  // Failed attempts filter.
  await page.click('[data-filter=attempts]');
  await page.waitForSelector('text=لا توجد محاولات فاشلة.');

  await page.click('[data-testid=tab-prompts]');
  await page.waitForSelector('[data-setting="prompt.daily_closing_form"]');

  const card = page.locator('[data-setting="prompt.daily_closing_form"]');
  await card.locator('textarea').fill('تعليماتي الجديدة لليومية');
  // Test the draft on the photo of reconciliation #1001.
  await card.locator('button', { hasText: 'تجربة على صورة' }).click();
  await card.locator('input[aria-label="رقم المطابقة"]').fill(String(m.number));
  await card.locator('button', { hasText: 'عرض الصور' }).click();
  reader.next('daily_closing_form', TABUK_FORM);
  await card.locator('.photo-pick button', { hasText: 'تشغيل' }).click();
  await card.locator('.test-out:has-text("net_sales")').waitFor();
  assert.equal(reader.calls.at(-1).prompts.instructions, 'تعليماتي الجديدة لليومية');

  await card.locator('button', { hasText: /^حفظ$/ }).click();
  await page.waitForSelector('[data-setting="prompt.daily_closing_form"] .chip.mine');
  const saved = (await srv.call('GET', '/api/admin/settings', { headers: { 'X-Admin-Key': KEY } })).data.settings.find((s) => s.key === 'prompt.daily_closing_form');
  assert.equal(saved.value, 'تعليماتي الجديدة لليومية');
  assert.deepEqual(errors, []);
});

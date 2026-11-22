// Owner-only admin page (/admin): edit the AI prompts and settings without redeploying, and test a
// draft prompt on photos already taken. The admin key is kept only for this browser tab.
import { h, ApiError, toast } from './ui.js';

const KEY = 'admin-key';
const getKey = () => { try { return sessionStorage.getItem(KEY); } catch { return null; } };
const setKey = (v) => { try { v ? sessionStorage.setItem(KEY, v) : sessionStorage.removeItem(KEY); } catch { /* ignore */ } };

async function admin(path, { method = 'GET', body } = {}) {
  const init = { method, headers: { 'X-Admin-Key': getKey() ?? '' }, cache: 'no-store' };
  if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  const res = await fetch(`/api${path}`, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data?.error?.code, data?.error?.message ?? `فشل الطلب (${res.status}).`);
  return data;
}

const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString('ar-SA') : '');
const KIND_NAMES = { daily_closing_form: 'اليومية', z_report: 'تقرير Z', bank_settlement: 'إيصال البنك', expense_invoice: 'فاتورة مصروف', cash: 'النقد' };

export async function renderAdmin(root) {
  document.title = 'لوحة الإدارة';
  if (!getKey()) return renderLogin(root);
  let settings;
  try {
    ({ settings } = await admin('/admin/settings'));
  } catch (err) {
    if (err.status === 401) setKey(null);
    return renderLogin(root, err.message);
  }
  root.replaceChildren(
    h('header', { class: 'admin-head' },
      h('h1', {}, 'لوحة الإدارة'),
      h('button', { class: 'btn small ghost', type: 'button', onclick: () => { setKey(null); renderLogin(root); } }, 'خروج')),
    h('p', { class: 'note info' }, 'التغييرات هنا تُطبّق مباشرة على الصورة التالية بدون تحديث التطبيق. كل حفظ يُحفظ في السجل ويمكن استرجاعه. جرّب التعليمات على صورة سابقة قبل الحفظ.'),
    aiCard(root, settings.filter((s) => s.group === 'ai')),
    ...settings.filter((s) => s.group === 'prompt').map((s) => promptCard(root, s)));
}

function renderLogin(root, message) {
  const input = h('input', { type: 'password', autocomplete: 'current-password', dir: 'ltr', required: true, 'aria-label': 'مفتاح الإدارة' });
  const form = h('form', { class: 'card narrow admin-login' },
    h('h1', {}, 'لوحة الإدارة'),
    message ? h('p', { class: 'note bad' }, message) : null,
    h('label', {}, 'مفتاح الإدارة', input),
    h('button', { class: 'btn primary', type: 'submit' }, 'دخول'));
  form.addEventListener('submit', (e) => { e.preventDefault(); setKey(input.value.trim()); renderAdmin(root); });
  root.replaceChildren(form);
}

function badge(s) {
  return s.isDefault ? h('span', { class: 'chip pending' }, 'الافتراضي') : h('span', { class: 'chip mine' }, `معدّل ${fmtDate(s.updatedAt)}`);
}

async function save(root, key, value) {
  try {
    await admin(`/admin/settings/${encodeURIComponent(key)}`, { method: 'PUT', body: { value } });
    toast(value === null ? 'تمت الاستعادة إلى الافتراضي.' : 'تم الحفظ. يُطبّق على الصورة التالية.', 'ok');
    renderAdmin(root);
  } catch (err) { toast(err.message, 'error'); }
}

function aiCard(root, items) {
  return h('section', { class: 'card' },
    h('h2', {}, 'إعدادات الذكاء الاصطناعي'),
    ...items.map((s) => {
      const sel = h('select', { 'aria-label': s.label }, ...s.options.map((o) => h('option', { value: o, selected: o === s.value ? true : null }, o)));
      return h('div', { class: 'setting-row' },
        h('label', {}, s.label, sel),
        badge(s),
        h('button', { class: 'btn small', type: 'button', onclick: () => save(root, s.key, sel.value) }, 'حفظ'),
        s.isDefault ? null : h('button', { class: 'btn small ghost', type: 'button', onclick: () => save(root, s.key, null) }, 'استعادة الافتراضي'));
    }));
}

function promptCard(root, s) {
  const ta = h('textarea', { class: 'prompt-text', dir: 'auto', rows: '14', spellcheck: 'false', 'aria-label': s.label, 'data-key': s.key });
  ta.value = s.value;
  const history = h('div', { class: 'history', hidden: true });
  const test = testPanel(s, ta);
  const fields = s.fields ? h('details', { class: 'fields-ref' }, h('summary', {}, 'الخانات التي يُطلب قراءتها (ثابتة في التطبيق)'),
    h('ul', { dir: 'ltr' }, ...Object.entries({ ...s.fields.amounts, ...s.fields.extras }).map(([k, v]) => h('li', {}, h('code', {}, k), ` — ${v}`)))) : null;
  return h('section', { class: 'card', 'data-setting': s.key },
    h('div', { class: 'doc-head' }, h('h2', {}, s.label), badge(s)),
    ta,
    h('div', { class: 'actions start' },
      h('button', { class: 'btn primary', type: 'button', onclick: () => save(root, s.key, ta.value) }, 'حفظ'),
      s.isDefault ? null : h('button', { class: 'btn', type: 'button', onclick: () => { if (window.confirm('استعادة النص الافتراضي؟')) save(root, s.key, null); } }, 'استعادة الافتراضي'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => toggleHistory(root, s, history, ta) }, 'السجل'),
      h('button', { class: 'btn ghost', type: 'button', onclick: () => { test.hidden = !test.hidden; } }, '🧪 تجربة على صورة')),
    history, test, fields);
}

async function toggleHistory(root, s, box, ta) {
  if (!box.hidden) { box.hidden = true; return; }
  try {
    const { history } = await admin(`/admin/settings/${encodeURIComponent(s.key)}/history`);
    box.replaceChildren(h('h3', {}, 'السجل'), history.length ? h('ul', {}, ...history.map((x) => h('li', {},
      h('span', { class: 'muted small' }, fmtDate(x.saved_at)), ' ',
      x.value === null ? h('em', {}, 'استعادة الافتراضي') : h('span', { class: 'snippet', dir: 'auto' }, x.value.slice(0, 120) + (x.value.length > 120 ? '…' : '')),
      ' ', h('button', { class: 'btn small ghost', type: 'button', onclick: () => { ta.value = x.value ?? s.default; ta.focus(); toast('نُسخ إلى مربع النص. اضغط حفظ لاعتماده.', 'info'); } }, 'نسخ للتحرير'))))
      : h('p', { class: 'muted' }, 'لا توجد تعديلات سابقة.'));
    box.hidden = false;
  } catch (err) { toast(err.message, 'error'); }
}

function testPanel(s, ta) {
  const number = h('input', { inputmode: 'numeric', dir: 'ltr', placeholder: 'مثال: 1001', 'aria-label': 'رقم المطابقة' });
  const list = h('div', { class: 'test-photos' });
  const out = h('pre', { class: 'test-out', dir: 'ltr', hidden: true });
  const wanted = s.kind ? [s.kind] : ['daily_closing_form', 'z_report', 'bank_settlement', 'expense_invoice'];
  const load = async () => {
    list.replaceChildren(h('p', { class: 'muted small' }, 'جاري التحميل…'));
    try {
      const { match, captures } = await admin(`/admin/matches/${encodeURIComponent(number.value.trim())}/captures`);
      const usable = captures.filter((c) => wanted.includes(c.kind));
      // For cash, one test per photo session (all its photos are read together).
      const shown = s.kind === 'cash' ? [...new Map(usable.map((c) => [c.session_id, c])).values()] : usable;
      list.replaceChildren(h('p', { class: 'muted small' }, `مطابقة #${match.number} — ${match.branchName} — ${match.businessDate}`),
        shown.length ? h('div', { class: 'photo-grid' }, ...shown.map((c) => photoButton(c, () => run(c)))) : h('p', { class: 'muted' }, 'لا توجد صور من هذا النوع في هذه المطابقة.'));
    } catch (err) { list.replaceChildren(h('p', { class: 'note bad' }, err.message)); }
  };
  const run = async (c) => {
    out.hidden = false;
    out.textContent = 'جاري التشغيل بالنص الموجود في المربع (بدون حفظ)…';
    const draft = s.key === 'prompt.documents.system' || s.key === 'prompt.cash.system' ? { system: ta.value } : { instructions: ta.value };
    try {
      const r = await admin('/admin/test', { method: 'POST', body: { captureId: c.id, draft } });
      out.textContent = `${KIND_NAMES[r.kind] ?? r.kind} · ${r.seconds} ثانية\n\n${JSON.stringify(r.result, null, 2)}`;
    } catch (err) { out.textContent = err.message; }
  };
  return h('div', { class: 'test-panel', hidden: true },
    h('h3', {}, 'تجربة النص الحالي على صورة سابقة (لا يُحفظ شيء)'),
    h('div', { class: 'setting-row' }, h('label', {}, 'رقم المطابقة', number), h('button', { class: 'btn small', type: 'button', onclick: load }, 'عرض الصور')),
    list, out);
}

function photoButton(c, onRun) {
  const img = h('img', { alt: KIND_NAMES[c.kind] ?? c.kind });
  // Images need the admin key header, so they are fetched rather than linked.
  fetch(`/api/admin/captures/${c.id}`, { headers: { 'X-Admin-Key': getKey() ?? '' } })
    .then((r) => (r.ok ? r.blob() : null)).then((b) => { if (b) img.src = URL.createObjectURL(b); }).catch(() => {});
  return h('figure', { class: 'photo-pick' }, img, h('figcaption', {}, KIND_NAMES[c.kind] ?? c.kind),
    h('button', { class: 'btn small primary', type: 'button', onclick: onRun }, 'تشغيل'));
}

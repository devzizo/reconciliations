import crypto from 'node:crypto';
import express from 'express';
import { sha256Hex } from '../auth.js';
import { HttpError } from '../errors.js';
import { normaliseCounts, totalHalalas } from '../services/denominations.js';

/**
 * Owner-only admin API (page: /admin). Lets the owner edit the AI prompts and settings, which take effect
 * on the next photo without redeploying, and test a draft prompt on photos already taken.
 * Protected by ADMIN_KEY (a Worker secret). Without it the admin API is switched off.
 */
const MAX_FAILURES = 10; // per IP per 15 minutes

export function adminRoutes({ db, audit, config, promptStore, documentReader, cashCounter, files }) {
  const r = express.Router();
  const json = express.json({ limit: '128kb' });

  async function requireAdmin(req, _res, next) {
    if (!config.adminKey) throw new HttpError(503, 'ADMIN_DISABLED', 'لوحة الإدارة غير مفعّلة على الخادم.');
    const since = new Date(Date.now() - 15 * 60_000).toISOString();
    const fails = (await db.get("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'admin.denied' AND ip = ? AND at > ?", req.ip ?? '', since)).n;
    if (fails >= MAX_FAILURES) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'محاولات كثيرة خاطئة. حاول بعد 15 دقيقة.');
    const a = Buffer.from(sha256Hex(String(req.get('x-admin-key') ?? '')), 'hex');
    const b = Buffer.from(sha256Hex(config.adminKey), 'hex');
    if (!crypto.timingSafeEqual(a, b)) {
      await audit.record({ req, action: 'admin.denied' });
      throw new HttpError(401, 'ADMIN_KEY_INVALID', 'مفتاح الإدارة غير صحيح.');
    }
    next();
  }
  r.use('/admin', requireAdmin);

  r.get('/admin/settings', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ settings: await promptStore.list() });
  });

  r.put('/admin/settings/:key', json, async (req, res) => {
    const value = req.body?.value === null || req.body?.value === '' ? null : req.body?.value;
    const err = promptStore.validate(req.params.key, value);
    if (err) throw new HttpError(400, 'INVALID_SETTING', err);
    const { reset } = await promptStore.set(req.params.key, value);
    await audit.record({ req, action: 'admin.setting_saved', entityType: 'setting', entityId: req.params.key, details: { reset, length: value?.length ?? 0, sha256: value ? sha256Hex(value) : null } });
    res.json({ settings: await promptStore.list() });
  });

  r.get('/admin/settings/:key/history', async (req, res) => {
    res.json({ history: await promptStore.history(req.params.key) });
  });

  // Photos of a reconciliation (by its number), to test prompts on.
  r.get('/admin/matches/:number/captures', async (req, res) => {
    const m = await db.get('SELECT m.*, b.name_ar FROM matches m JOIN branches b ON b.id = m.branch_id WHERE m.number = ?', Number.parseInt(req.params.number, 10) || 0);
    if (!m) throw new HttpError(404, 'NOT_FOUND', 'لا توجد مطابقة بهذا الرقم.');
    const captures = await db.all("SELECT id, session_id, kind, seq, captured_at FROM captures WHERE match_id = ? AND status = 'active' ORDER BY captured_at", m.id);
    res.json({ match: { number: m.number, publicId: m.public_id, branchName: m.name_ar, businessDate: m.business_date }, captures });
  });

  r.get('/admin/captures/:id', async (req, res) => {
    const c = await db.get('SELECT * FROM captures WHERE id = ?', req.params.id);
    if (!c) throw new HttpError(404, 'NOT_FOUND', 'الصورة غير موجودة.');
    res.set('Cache-Control', 'private, no-store');
    res.type('image/jpeg').send(await files.get(c.storage_key));
  });

  // Run the reading on an existing photo with the saved prompts, or with a draft. Nothing is saved.
  r.post('/admin/test', json, async (req, res) => {
    const c = await db.get('SELECT * FROM captures WHERE id = ?', String(req.body?.captureId ?? ''));
    if (!c) throw new HttpError(404, 'NOT_FOUND', 'الصورة غير موجودة.');
    const draft = req.body?.draft ?? {};
    const started = Date.now();
    let result;
    if (c.kind === 'cash') {
      const all = await db.all("SELECT * FROM captures WHERE session_id = ? AND status = 'active' ORDER BY seq", c.session_id);
      const images = [];
      for (const x of all) images.push({ id: x.id, bytes: await files.get(x.storage_key) });
      const prompts = await promptStore.promptsFor('cash', draft);
      const a = await cashCounter.analyze(images, prompts);
      const counts = normaliseCounts(a.counts);
      result = { ...a, counts, totalHalalas: totalHalalas(counts), photos: images.length, model: a.model ?? prompts.model };
    } else if (promptStore.defs.some((d) => d.kind === c.kind)) {
      const branches = await db.all('SELECT id, name, name_ar FROM branches WHERE active = 1 AND norm_name IS NOT NULL ORDER BY name_ar');
      result = await documentReader.read({ kind: c.kind, bytes: await files.get(c.storage_key), branches, prompts: await promptStore.promptsFor(c.kind, draft) });
    } else {
      throw new HttpError(400, 'UNSUPPORTED', 'هذا النوع من الصور لم يعد مستخدمًا.');
    }
    await audit.record({ req, action: 'admin.prompt_tested', entityType: 'capture', entityId: c.id, details: { kind: c.kind, draft: Object.keys(draft) } });
    res.json({ kind: c.kind, seconds: Math.round((Date.now() - started) / 100) / 10, result });
  });

  return r;
}

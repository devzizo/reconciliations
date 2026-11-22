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

  // ---------------------------------------------------------------- reconciliations & attempts

  const KIND_ORDER = ['daily_closing_form', 'z_report', 'bank_settlement', 'expense_invoice', 'cash'];

  // All reconciliations, complete (approved) and not. filter: all | submitted | open
  r.get('/admin/matches', async (req, res) => {
    const filter = ['submitted', 'open'].includes(req.query.filter) ? req.query.filter : 'all';
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 300);
    const number = Number.parseInt(req.query.number, 10);
    const where = [];
    const params = [];
    if (filter !== 'all') { where.push('m.status = ?'); params.push(filter); }
    if (Number.isInteger(number)) { where.push('m.number = ?'); params.push(number); }
    const rows = await db.all(`SELECT m.*, b.name_ar, b.name,
        (SELECT group_concat(kind) FROM readings r WHERE r.match_id = m.id AND r.state = 'current') AS kinds,
        (SELECT fields_json FROM readings r WHERE r.match_id = m.id AND r.kind = 'daily_closing_form' AND r.state = 'current') AS form_json,
        (SELECT total_halalas FROM cash_confirmations c WHERE c.match_id = m.id) AS cash_total,
        (SELECT COUNT(*) FROM readings r WHERE r.match_id = m.id AND r.state = 'rejected') AS rejected
      FROM matches m JOIN branches b ON b.id = m.branch_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY m.updated_at DESC LIMIT ?`, ...params, limit);
    const counts = await db.get("SELECT COUNT(*) AS total, SUM(status = 'submitted') AS submitted, SUM(status = 'open') AS open, SUM(status = 'submitted' AND result = 'matched') AS matched FROM matches");
    res.set('Cache-Control', 'no-store');
    res.json({
      counts: { total: counts.total ?? 0, submitted: counts.submitted ?? 0, open: counts.open ?? 0, matched: counts.matched ?? 0 },
      matches: rows.map((m) => {
        const have = new Set(String(m.kinds ?? '').split(',').filter(Boolean));
        if (m.cash_total !== null) have.add('cash'); else have.delete('cash');
        const outflow = m.form_json ? JSON.parse(m.form_json).cash_outflow ?? 0 : 0;
        const needed = KIND_ORDER.filter((k) => k !== 'expense_invoice' || outflow >= 30);
        return {
          number: m.number, publicId: m.public_id, branchName: m.name_ar || m.name, businessDate: m.business_date,
          status: m.status, result: m.result, createdAt: m.created_at, updatedAt: m.updated_at, submittedAt: m.submitted_at,
          documents: needed.map((k) => ({ kind: k, done: have.has(k) })), rejectedPhotos: m.rejected,
        };
      }),
    });
  });

  // Photographs that did not become part of a reconciliation: rejected readings, or never sent for reading.
  r.get('/admin/attempts', async (req, res) => {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 100, 1), 300);
    const rows = await db.all(`SELECT s.id, s.kind, s.status AS session_status, s.created_at, s.finalized_at, s.client_ip, s.user_agent,
        m.number, m.public_id,
        r.status AS reading_status, r.rejected_code, r.rejected_message, r.issues_json, r.extras_json,
        (SELECT id FROM captures c WHERE c.session_id = s.id AND c.status = 'active' ORDER BY seq LIMIT 1) AS capture_id,
        (SELECT COUNT(*) FROM captures c WHERE c.session_id = s.id) AS photos
      FROM camera_sessions s
      LEFT JOIN readings r ON r.session_id = s.id
      LEFT JOIN matches m ON m.id = s.match_id
      WHERE (r.state = 'rejected' OR (r.id IS NULL AND EXISTS (SELECT 1 FROM captures c WHERE c.session_id = s.id)))
      ORDER BY s.created_at DESC LIMIT ?`, limit);
    res.set('Cache-Control', 'no-store');
    res.json({
      attempts: rows.map((a) => ({
        sessionId: a.id, kind: a.kind, at: a.finalized_at ?? a.created_at, photos: a.photos, captureId: a.capture_id,
        match: a.number ? { number: a.number, publicId: a.public_id } : null,
        outcome: a.reading_status ? 'rejected' : 'not_sent',
        reason: a.rejected_message ?? (a.reading_status ? null : (a.session_status === 'open' ? 'التُقطت صورة ولم تُرسل للقراءة (أُغلقت الكاميرا أو انقطع الاتصال).' : 'لم تُرسل للقراءة.')),
        code: a.rejected_code, issues: a.issues_json ? JSON.parse(a.issues_json) : [], read: a.extras_json ? JSON.parse(a.extras_json) : {},
        device: { ip: a.client_ip, userAgent: a.user_agent },
      })),
    });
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

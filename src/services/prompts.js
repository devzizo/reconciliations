import { DOCUMENT_SYSTEM_PROMPT, DOCUMENTS, defaultInstructions } from './documentReader.js';
import { CASH_SYSTEM_PROMPT } from './cashCounter.js';

/**
 * Prompts and AI settings the owner can change from the admin page. Stored in the `settings` table;
 * anything not stored uses the default from the code. Read on every photo, so changes apply immediately.
 */
export const MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const MAX_PROMPT = 20_000;

export function settingDefinitions(config) {
  return [
    { key: 'ai.model', group: 'ai', label: 'النموذج', type: 'select', options: MODELS, default: config.aiModel },
    { key: 'ai.effort', group: 'ai', label: 'مستوى التفكير (أعلى = أدق وأبطأ وأغلى)', type: 'select', options: EFFORTS, default: 'high' },
    { key: 'prompt.documents.system', group: 'prompt', label: 'التعليمات العامة لقراءة كل المستندات', type: 'text', default: DOCUMENT_SYSTEM_PROMPT },
    ...Object.keys(DOCUMENTS).map((kind) => ({ key: `prompt.${kind}`, group: 'prompt', kind, label: `تعليمات قراءة: ${DOCUMENTS[kind].nameAr}`, type: 'text', default: defaultInstructions(kind),
      fields: { amounts: DOCUMENTS[kind].amounts, extras: DOCUMENTS[kind].extras } })),
    { key: 'prompt.cash.system', group: 'prompt', kind: 'cash', label: 'تعليمات عدّ النقد', type: 'text', default: CASH_SYSTEM_PROMPT },
  ];
}

export function createPromptStore(db, config) {
  const defs = settingDefinitions(config);
  const byKey = new Map(defs.map((d) => [d.key, d]));

  async function stored() {
    return new Map((await db.all('SELECT key, value, updated_at FROM settings')).map((r) => [r.key, r]));
  }

  return {
    defs,
    async list() {
      const s = await stored();
      return defs.map((d) => ({ ...d, value: s.get(d.key)?.value ?? d.default, isDefault: !s.has(d.key), updatedAt: s.get(d.key)?.updated_at ?? null }));
    },
    /** Prompts and settings for one kind of photo (a document kind or 'cash'). */
    async promptsFor(kind, draft = {}) {
      const s = await stored();
      const v = (key) => s.get(key)?.value ?? byKey.get(key).default;
      const base = { model: v('ai.model'), effort: v('ai.effort') };
      const p = kind === 'cash' ? { ...base, system: v('prompt.cash.system') } : { ...base, system: v('prompt.documents.system'), instructions: v(`prompt.${kind}`) };
      for (const k of ['model', 'effort', 'system', 'instructions']) if (typeof draft[k] === 'string' && draft[k].trim()) p[k] = draft[k];
      return p;
    },
    validate(key, value) {
      const d = byKey.get(key);
      if (!d) return 'إعداد غير معروف.';
      if (value === null) return null;
      if (typeof value !== 'string' || !value.trim()) return 'القيمة فارغة.';
      if (d.type === 'select' && !d.options.includes(value)) return 'قيمة غير مسموحة.';
      if (value.length > MAX_PROMPT) return `النص أطول من ${MAX_PROMPT} حرف.`;
      return null;
    },
    /** Save a value; null (or the default itself) resets to the default. Every change goes to the history. */
    async set(key, value) {
      const now = new Date().toISOString();
      const reset = value === null || value === byKey.get(key).default;
      if (reset) await db.run('DELETE FROM settings WHERE key = ?', key);
      else await db.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
        ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, value, now);
      await db.run('INSERT INTO settings_history (key, value, saved_at) VALUES (?, ?, ?)', key, reset ? null : value, now);
      return { reset };
    },
    async history(key) {
      return db.all('SELECT id, value, saved_at FROM settings_history WHERE key = ? ORDER BY id DESC LIMIT 30', key);
    },
  };
}

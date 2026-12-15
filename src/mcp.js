import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { normaliseBranchName } from './services/branches.js';
import { FIELD_LABELS } from './services/checks.js';
import { weekdayOf } from './services/checks.js';

/**
 * Read-only MCP server for querying reconciliations (مطابقات) from Claude or any MCP client.
 * Served at /mcp by src/routes/mcp.js (Streamable HTTP, stateless), protected by MCP_KEY.
 * Nothing here can change data.
 */
const CHARACTER_LIMIT = 25_000;
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const FORMAT = z.enum(['markdown', 'json']).default('markdown').describe("'markdown' (readable, default) or 'json' (structured data)");
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const sar = (h) => (h === null || h === undefined ? '—' : (h / 100).toFixed(2));
const STATUS_AR = (m) => (m.status === 'open' ? 'غير مكتملة' : m.result === 'matched' ? 'مطابقة' : 'غير مطابقة');
const DOC_AR = { daily_closing_form: 'اليومية', z_report: 'تقرير Z', bank_settlement: 'إيصال البنك', expense_invoice: 'فواتير المصروفات', cash: 'عدّ النقد' };

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const json = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data });

/** Shrink a page until it fits the character limit (fewer items, never truncated text). */
function fit(items, render) {
  let list = items;
  let out = render(list);
  while (list.length > 1 && JSON.stringify(out).length > CHARACTER_LIMIT) {
    list = list.slice(0, Math.ceil(list.length / 2));
    out = render(list);
  }
  return { out, shown: list.length };
}

export function createMcpFactory({ db, matches, baseUrl }) {
  const link = (pid) => `${baseUrl}/m/${pid}`;

  // Branch filter: matches the normalised name, so "فرع تبوك" finds "تبوك".
  async function branchIds(name) {
    const norm = normaliseBranchName(name);
    if (!norm) return null;
    const rows = await db.all("SELECT id FROM branches WHERE norm_name LIKE ? ESCAPE '\\'", `%${norm.replace(/[%_\\]/g, (c) => `\\${c}`)}%`);
    return rows.map((r) => r.id);
  }

  return function createServer() {
    const server = new McpServer({ name: 'reconciliations-mcp-server', version: '1.0.0' });

    // ------------------------------------------------------------------ list
    server.registerTool('recon_list_reconciliations', {
      title: 'قائمة المطابقات',
      description: `List daily closing reconciliations (مطابقات), newest business date first, with filters.
Returns for each: number (رقم المطابقة), branch, business date, status (open = incomplete / submitted = approved), result (matched / unmatched), the link to view it, and for approved ones how many checks did not match (null for incomplete ones).
Use recon_get_reconciliation for one reconciliation's full figures and notes report, and recon_summary for totals per branch.
Examples: "unmatched reconciliations this week" → result='unmatched', date_from; "Tabuk in November" → branch='تبوك', date_from='2026-11-01', date_to='2026-11-30'.`,
      inputSchema: z.strictObject({
        status: z.enum(['all', 'submitted', 'open']).default('all').describe("'submitted' = approved (مكتملة), 'open' = not finished (غير مكتملة)"),
        result: z.enum(['any', 'matched', 'unmatched']).default('any').describe('Only approved reconciliations have a final result'),
        branch: z.string().max(80).optional().describe('Branch name as written on the forms, e.g. "تبوك" (spelling variants match)'),
        date_from: DATE.optional().describe('First business date to include, YYYY-MM-DD'),
        date_to: DATE.optional().describe('Last business date to include, YYYY-MM-DD'),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
        response_format: FORMAT,
      }),
      annotations: READ_ONLY,
    }, async (a) => {
      const where = [];
      const params = [];
      if (a.status !== 'all') { where.push('m.status = ?'); params.push(a.status); }
      if (a.result !== 'any') { where.push("m.status = 'submitted' AND m.result = ?"); params.push(a.result); }
      if (a.date_from) { where.push('m.business_date >= ?'); params.push(a.date_from); }
      if (a.date_to) { where.push('m.business_date <= ?'); params.push(a.date_to); }
      if (a.branch) {
        const ids = await branchIds(a.branch);
        if (!ids?.length) return { isError: true, ...text(`No branch matches "${a.branch}". Call recon_list_branches to see branch names.`) };
        where.push(`m.branch_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      }
      const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = (await db.get(`SELECT COUNT(*) AS n FROM matches m ${w}`, ...params)).n;
      const rows = await db.all(`SELECT m.*, b.name_ar, b.name FROM matches m JOIN branches b ON b.id = m.branch_id ${w}
        ORDER BY m.business_date DESC, m.number DESC LIMIT ? OFFSET ?`, ...params, a.limit, a.offset);
      // Cheap per row: approved reconciliations carry their frozen report; open ones are summarised
      // without rebuilding every check (use recon_get_reconciliation for that).
      const items = rows.map((m) => {
        const rep = m.report_json ? JSON.parse(m.report_json) : null;
        return { number: m.number, branch: m.name_ar || m.name, business_date: m.business_date, weekday: weekdayOf(m.business_date),
          status: m.status, result: m.status === 'submitted' ? m.result : null, status_ar: STATUS_AR(m),
          unmatched_checks: rep ? rep.checks.filter((c) => !c.ok).length : null,
          alerts: rep ? rep.warnings.length + rep.missing.length : null, link: link(m.public_id) };
      });
      const render = (list) => {
        const next = a.offset + list.length;
        const page = { total, count: list.length, offset: a.offset, has_more: total > next, ...(total > next ? { next_offset: next } : {}), reconciliations: list };
        if (a.response_format === 'json') return json(page);
        const lines = [`# المطابقات (${list.length} من ${total})`, ''];
        for (const r of list) lines.push(`- **#${r.number}** — ${r.branch} — ${r.weekday} ${r.business_date} — ${r.status_ar}${r.unmatched_checks ? ` — ${r.unmatched_checks} غير مطابق` : ''}${r.alerts ? ` — ${r.alerts} تنبيه` : ''} — ${r.link}`);
        if (!list.length) lines.push('لا توجد مطابقات بهذه الشروط.');
        if (page.has_more) lines.push('', `More results: call again with offset=${page.next_offset}.`);
        return text(lines.join('\n'));
      };
      return fit(items, render).out;
    });

    // ------------------------------------------------------------------ one
    server.registerTool('recon_get_reconciliation', {
      title: 'تفاصيل مطابقة',
      description: `Full details of one reconciliation by its number (رقم المطابقة, e.g. 1001): branch, date, status, the figures read from every photographed document (closing form, Z report, bank receipt, expense invoices, cash count), every check with its difference (غير مطابق in red on the site), yellow alerts, missing documents, the notes written on the form, and the view link.
Use recon_list_reconciliations first if you don't know the number.`,
      inputSchema: z.strictObject({
        number: z.number().int().min(1).describe('Reconciliation number, e.g. 1001'),
        response_format: FORMAT,
      }),
      annotations: READ_ONLY,
    }, async ({ number, response_format: fmt }) => {
      const m = await db.get('SELECT * FROM matches WHERE number = ?', number);
      if (!m) return { isError: true, ...text(`No reconciliation #${number}. Use recon_list_reconciliations to find numbers.`) };
      const d = await matches.viewDetail(m);
      const docs = {};
      for (const [kind, doc] of Object.entries(d.documents)) {
        docs[kind] = doc ? { read_at: doc.readAt, values: Object.fromEntries(Object.entries(doc.fields).map(([k, v]) => [FIELD_LABELS[kind]?.[k] ?? k, v === null ? null : v / 100])),
          unclear_fields: doc.lowConfidence.map((k) => FIELD_LABELS[kind]?.[k] ?? k), ...(doc.extras?.notes ? { notes: doc.extras.notes } : {}) } : null;
      }
      const data = {
        number: d.match.number, branch: d.match.branchName, business_date: d.match.businessDate, weekday: d.match.weekday,
        status: d.match.status, status_ar: STATUS_AR(d.match), result: d.match.status === 'submitted' ? d.match.result : null,
        submitted_at: d.match.submittedAt, link: link(d.match.publicId), report_frozen_at_approval: d.report?.frozen ?? false,
        checks: d.checks.map((c) => ({ title: c.title, matched: c.ok, ...(c.flag ? { detail: c.text } : { left: { label: c.left.label, sar: c.left.halalas / 100 }, right: { label: c.right.label, sar: c.right.halalas / 100 }, difference_sar: c.diffHalalas / 100 }) })),
        alerts: d.warnings.map((w) => w.text),
        missing_documents: d.missing.map((x) => x.text),
        documents: docs,
        expenses: d.expenses.map((x) => ({ amount_sar: x.fields.amount === null ? null : x.fields.amount / 100, vendor: x.extras?.vendor ?? null })),
        cash_counted_sar: d.cash.confirmed ? d.cash.confirmed.totalHalalas / 100 : null,
        notes_on_form: d.report?.formNotes ?? null,
      };
      if (fmt === 'json') return json(data);
      const L = [`# مطابقة #${data.number} — ${data.branch} — ${data.weekday} ${data.business_date}`, `الحالة: **${data.status_ar}**${data.submitted_at ? ` (اعتُمدت ${data.submitted_at})` : ''}`, `الرابط: ${data.link}`, ''];
      const bad = d.checks.filter((c) => !c.ok);
      L.push(`## غير مطابق (${bad.length})`);
      for (const c of bad) L.push(c.flag ? `- ✗ ${c.text}` : `- ✗ ${c.title}: ${c.left.label} ${sar(c.left.halalas)} / ${c.right.label} ${sar(c.right.halalas)} — الفرق ${sar(c.diffHalalas)} ريال`);
      if (!bad.length) L.push('- لا يوجد');
      L.push('', `## تنبيهات (${data.alerts.length + data.missing_documents.length})`, ...[...data.missing_documents, ...data.alerts].map((t) => `- ${t}`));
      L.push('', `## مطابق (${d.checks.length - bad.length})`, ...d.checks.filter((c) => c.ok).map((c) => `- ✓ ${c.title}`));
      L.push('', '## الأرقام المقروءة');
      for (const [kind, doc] of Object.entries(data.documents)) {
        L.push(`### ${DOC_AR[kind]}`);
        if (!doc) { L.push('لم يُصوّر.'); continue; }
        for (const [k, v] of Object.entries(doc.values)) L.push(`- ${k}: ${v === null ? 'فارغة' : v.toFixed(2)}`);
      }
      if (data.expenses.length) L.push('', `### ${DOC_AR.expense_invoice}`, ...data.expenses.map((x, i) => `- فاتورة ${i + 1}${x.vendor ? ` (${x.vendor})` : ''}: ${x.amount_sar ?? 'غير مقروءة'}`));
      L.push('', `### ${DOC_AR.cash}`, data.cash_counted_sar === null ? 'لم يُؤكَّد بعد.' : `${data.cash_counted_sar.toFixed(2)} ريال`);
      if (data.notes_on_form) L.push('', '## ملاحظات مكتوبة في اليومية', data.notes_on_form);
      return text(L.join('\n'));
    });

    // ------------------------------------------------------------------ summary
    server.registerTool('recon_summary', {
      title: 'ملخص المطابقات حسب الفرع',
      description: `Totals per branch for a date range: number of reconciliations, approved / matched / unmatched / incomplete, total net sales from the closing forms, total cash counted, and the sum of cash differences (counted cash vs closing cash balance). Amounts are null when nothing was read; net_sales_missing_days counts closing forms whose net sales box was empty.
Use for questions like "which branch has the most unmatched days this month" or "total net sales per branch last week".`,
      inputSchema: z.strictObject({
        date_from: DATE.describe('First business date, YYYY-MM-DD'),
        date_to: DATE.describe('Last business date, YYYY-MM-DD'),
        branch: z.string().max(80).optional().describe('Limit to one branch (name as written)'),
        response_format: FORMAT,
      }),
      annotations: READ_ONLY,
    }, async (a) => {
      const params = [a.date_from, a.date_to];
      let extra = '';
      if (a.branch) {
        const ids = await branchIds(a.branch);
        if (!ids?.length) return { isError: true, ...text(`No branch matches "${a.branch}". Call recon_list_branches.`) };
        extra = ` AND m.branch_id IN (${ids.map(() => '?').join(',')})`;
        params.push(...ids);
      }
      const rows = await db.all(`SELECT b.name_ar AS branch, COUNT(*) AS total,
          SUM(m.status = 'submitted') AS approved, SUM(m.status = 'submitted' AND m.result = 'matched') AS matched,
          SUM(m.status = 'submitted' AND m.result = 'unmatched') AS unmatched, SUM(m.status = 'open') AS incomplete,
          SUM(CAST(json_extract(f.fields_json, '$.net_sales') AS INTEGER)) AS net_sales,
          SUM(f.id IS NOT NULL AND json_extract(f.fields_json, '$.net_sales') IS NULL) AS net_missing,
          SUM(c.total_halalas) AS cash_counted,
          SUM(CASE WHEN c.total_halalas IS NOT NULL AND json_extract(f.fields_json, '$.closing_cash_balance') IS NOT NULL
                   THEN c.total_halalas - CAST(json_extract(f.fields_json, '$.closing_cash_balance') AS INTEGER) END) AS cash_difference
        FROM matches m JOIN branches b ON b.id = m.branch_id
        LEFT JOIN readings f ON f.match_id = m.id AND f.kind = 'daily_closing_form' AND f.state = 'current'
        LEFT JOIN cash_confirmations c ON c.match_id = m.id
        WHERE m.business_date BETWEEN ? AND ?${extra}
        GROUP BY b.id ORDER BY total DESC`, ...params);
      const money = (v) => (v === null || v === undefined ? null : v / 100); // null = not read / not available
      const branches = rows.map((r) => ({ branch: r.branch, reconciliations: r.total, approved: r.approved ?? 0, matched: r.matched ?? 0, unmatched: r.unmatched ?? 0,
        incomplete: r.incomplete ?? 0, net_sales_sar: money(r.net_sales), net_sales_missing_days: r.net_missing ?? 0,
        cash_counted_sar: money(r.cash_counted), cash_difference_sar: money(r.cash_difference) }));
      const data = { date_from: a.date_from, date_to: a.date_to, branches };
      if (a.response_format === 'json') return json(data);
      const L = [`# ملخص المطابقات ${a.date_from} → ${a.date_to}`, ''];
      const f2 = (v) => (v === null ? 'غير متوفر' : v.toFixed(2));
      for (const b of branches) L.push(`- **${b.branch}**: ${b.reconciliations} مطابقة (مكتملة ${b.approved}: مطابقة ${b.matched}، غير مطابقة ${b.unmatched}؛ غير مكتملة ${b.incomplete}) — صافي المبيعات ${f2(b.net_sales_sar)}${b.net_sales_missing_days ? ` (فارغ في ${b.net_sales_missing_days} يومية)` : ''} — النقد المعدود ${f2(b.cash_counted_sar)} — مجموع فروقات النقد ${f2(b.cash_difference_sar)} ريال`);
      if (!branches.length) L.push('لا توجد مطابقات في هذه الفترة.');
      return text(L.join('\n'));
    });

    // ------------------------------------------------------------------ attempts
    server.registerTool('recon_list_failed_attempts', {
      title: 'المحاولات الفاشلة',
      description: `Photographs that did not become part of a reconciliation, newest first: rejected readings (with the reason, e.g. unreadable date, a second phone trying a day that already has a reconciliation, a blurry Z report) and photos never sent for reading. Includes the document type, time, and the reconciliation number when there was one.`,
      inputSchema: z.strictObject({
        since: DATE.optional().describe('Only attempts on or after this date, YYYY-MM-DD'),
        limit: z.number().int().min(1).max(100).default(20),
        response_format: FORMAT,
      }),
      annotations: READ_ONLY,
    }, async (a) => {
      const rows = await db.all(`SELECT s.kind, s.status AS session_status, COALESCE(s.finalized_at, s.created_at) AS at, m.number, m.public_id,
          r.status AS reading_status, r.rejected_message, r.issues_json
        FROM camera_sessions s LEFT JOIN readings r ON r.session_id = s.id LEFT JOIN matches m ON m.id = s.match_id
        WHERE (r.state = 'rejected' OR (r.id IS NULL AND EXISTS (SELECT 1 FROM captures c WHERE c.session_id = s.id)))
          AND s.created_at >= ?
        ORDER BY s.created_at DESC LIMIT ?`, a.since ?? '0000', a.limit);
      const attempts = rows.map((r) => ({ at: r.at, document: DOC_AR[r.kind] ?? r.kind, reconciliation: r.number ?? null, link: r.public_id ? link(r.public_id) : null,
        outcome: r.reading_status ? 'rejected' : 'not_sent',
        reason: r.rejected_message ?? (r.reading_status ? (JSON.parse(r.issues_json ?? '[]')[0] ?? null) : 'التُقطت صورة ولم تُرسل للقراءة.') }));
      if (a.response_format === 'json') return json({ count: attempts.length, attempts });
      const L = [`# المحاولات الفاشلة (${attempts.length})`, ''];
      for (const x of attempts) L.push(`- ${x.at} — ${x.document}${x.reconciliation ? ` (مطابقة #${x.reconciliation})` : ' (قبل إنشاء المطابقة)'} — ${x.reason ?? '—'}`);
      if (!attempts.length) L.push('لا توجد محاولات فاشلة.');
      return text(L.join('\n'));
    });

    // ------------------------------------------------------------------ branches
    server.registerTool('recon_list_branches', {
      title: 'الفروع',
      description: 'List the branches (created from the names written on the forms) with how many reconciliations each has and the latest business date. Use the names as the "branch" filter in the other tools.',
      inputSchema: z.strictObject({ response_format: FORMAT }),
      annotations: READ_ONLY,
    }, async ({ response_format: fmt }) => {
      const rows = await db.all(`SELECT b.name_ar, b.name, COUNT(m.id) AS n, MAX(m.business_date) AS last
        FROM branches b LEFT JOIN matches m ON m.branch_id = b.id WHERE b.active = 1 AND b.norm_name IS NOT NULL
        GROUP BY b.id ORDER BY n DESC, b.name_ar`);
      const branches = rows.map((r) => ({ branch: r.name_ar || r.name, reconciliations: r.n, last_business_date: r.last }));
      if (fmt === 'json') return json({ branches });
      return text([`# الفروع (${branches.length})`, '', ...branches.map((b) => `- **${b.branch}** — ${b.reconciliations} مطابقة${b.last_business_date ? ` — آخرها ${b.last_business_date}` : ''}`)].join('\n'));
    });

    return server;
  };
}

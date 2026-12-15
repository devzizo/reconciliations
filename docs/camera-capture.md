# Camera-only capture and how a reconciliation is built

Every figure in a reconciliation ("مطابقة") comes from a photograph taken with the **live camera**
inside the app and read by AI. Nothing is typed, nothing can be edited, and no file, PDF or gallery
image can be uploaded. To change a number, the employee corrects the handwriting on the paper and
photographs it again.

## Flow

0. The blank form can be downloaded from the home page (`public/daily-closing-form.pdf`, generated from
   `forms/daily-closing-form.html` by `node scripts/build-form.mjs`), printed and filled in by hand.
1. **مطابقة جديدة** → live camera → photograph the daily closing form (FIN-DCF-01).
   The AI reads the **branch name as written** (a new name creates the branch automatically; spelling
   variants such as "فرع تبوك" / "تبوك" / "تَبوك" are the same branch — `src/services/branches.js`), the
   **date**, the weekday and every amount. The reconciliation is created with the next sequential number. If the branch or date can't be
   read, nothing is created and the employee is asked to photograph again.
   One reconciliation per branch per day: a second phone photographing the same day's form is shown
   the existing reconciliation's number instead.
2. On the same phone, photograph: Z report, bank settlement receipt, one invoice per expense (required
   when an expense is written on the form), and the cash. (The cash deposit receipt is no longer asked for.)
3. Cash: the AI lists every banknote with its **serial number**. A note seen in several photographs is
   counted once (and reported); notes whose serial can't be read are counted but reported (yellow). If
   the same serial numbers appear in **another branch's** confirmed cash count within 7 days, the
   reconciliation gets a red "تكرار أوراق نقدية" item. The employee compares and **confirms** (or
   photographs again).
4. **اعتماد المطابقة** once every required photograph is in. The result and the **notes report**
   (mismatches with differences, alerts, the notes written on the form) are stored with the
   reconciliation; its link / QR code always shows the report exactly as approved, with a print button.

There is no public list. The home page shows only the latest reconciliation started on that phone
(number, branch, date, status, QR code, copyable link). Every reconciliation stays in the database and
opens only through its own unguessable link or its QR code. Only the phone that started a reconciliation holds its secret
edit token (kept in that browser) and can add photographs to it.

## Rules (`src/services/checks.js`)

| Check | Compared |
|---|---|
| gross − returns = net | closing form |
| payment methods = net | mada + mastercard + visa + tamara + tabby + cash (overage/shortage excluded) |
| Z report ↔ form | net sales, cash, mada, visa (Z) vs visa + mastercard (form) |
| bank receipt ↔ form | mada; visa + mastercard |
| expenses | sum of invoices vs cash outflow |
| cash | counted cash vs closing cash balance |

Differences under 0.30 SAR are treated as matching and not mentioned. Other differences are shown in red
("غير مطابق") with the amount to two decimals. Empty or unclear fields, missing photographs and date
inconsistencies are yellow alerts.

## Capture integrity

- The client's camera details are sent in an ASCII-escaped header (Arabic-language phones report an
  Arabic camera name, which browsers refuse to put in a header as-is).
- Live `getUserMedia()` preview, rear camera preferred; frames go `<video>` → `<canvas>` → JPEG and are
  uploaded immediately. No `<input type=file>`, no paste/drop, no download links, no `<img>` of a captured
  frame (iOS "Save to Photos"); the camera is released when the app goes to the background.
- Each photo needs a short-lived, server-issued camera session (secret token, 10 minutes, one kind, one
  reconciliation). Server-side checks: raw `image/jpeg` only (multipart/PDF → 415), complete JPEG, minimum
  resolution, no camera EXIF (gallery photos → 422). Server timestamps, UUIDs and SHA-256 for every image.
- Append-only, hash-chained `audit_log` (sessions, captures, retakes, readings, refusals, confirmations,
  submissions, client IP from Cloudflare).
- Per-IP limit of 60 camera sessions per hour.

## Limits — read this

- **There are no user accounts.** Anyone with the site address can start a reconciliation for any
  branch whose form they can photograph, and anyone holding a reconciliation's link or QR code can view it
  and its document photos.
  Cash photos are only shown to the phone that took them. If that is not acceptable, put the site behind
  Cloudflare Access (or bring back sign-in).
- Browser capture cannot prove a scene is live: a virtual camera, a photo of a screen, or a scripted
  client can still submit an image. The controls above remove the easy paths and leave an evidence trail;
  they are not absolute anti-fraud protection.
- Every reading costs an AI call; the per-IP limit reduces, but does not prevent, abuse of the open site.
- An optional native attested-capture channel exists server-side (`/attested-captures`, see
  `src/services/attestation.js`); it returns 501 until a verifier is configured. The native app is not included.

## Owner's admin page (`/admin`)

Not linked anywhere; opened with the `ADMIN_KEY` Worker secret (set or change it in the Cloudflare dashboard
or with `npx wrangler secret put ADMIN_KEY`; unset = admin switched off; 10 wrong keys from one address
block it for 15 minutes). Tab **المطابقات والمحاولات** lists every reconciliation — complete (approved) and incomplete — with
the documents photographed / missing and a button to open it, plus counts and a search by number. The
**محاولات فاشلة** filter lists photographs that did not become part of a reconciliation (rejected
readings with the reason, or photos never sent for reading) with the photo itself.

Tab **تعليمات الذكاء الاصطناعي** — the owner can, without any redeploy:

- choose the model (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`) and the effort level;
- edit the general document-reading instructions, the instructions for each document, and the cash-counting
  instructions (stored in the `settings` table, every save kept in `settings_history`, reset to default any time);
- test a draft on photos of an existing reconciliation (by its number) and see the raw result — nothing is saved.

The fields that are read (and the checks between them) are fixed in the code; the page lists them so the
instructions can refer to them by name.

## MCP server for querying reconciliations (`/mcp`)

Read-only MCP server (Streamable HTTP, stateless; `src/mcp.js`, `src/routes/mcp.js`) so Claude or any MCP
client can answer questions about the reconciliations. Switched off until the `MCP_KEY` Worker secret is
set; 10 wrong keys from one address block it for 15 minutes. It cannot change anything.

| Tool | What it answers |
|---|---|
| `recon_list_reconciliations` | list with filters: status (complete / incomplete), result (matched / unmatched), branch, date range; paginated; each with its link |
| `recon_get_reconciliation` | one reconciliation by number: every figure read, every check with its difference, alerts, missing documents, cash counted, notes on the form |
| `recon_summary` | per branch for a date range: counts, matched / unmatched / incomplete, net sales, cash counted, cash differences |
| `recon_list_failed_attempts` | rejected / unsent photographs with the reason |
| `recon_list_branches` | branches with their number of reconciliations and latest date |

Connecting:
- **claude.ai** (Settings → Connectors → Add custom connector): URL `https://reconciliations.dev-zizo.workers.dev/mcp/<MCP_KEY>`
  (the key is part of the URL because the connector form has no header field — keep the URL private).
- **Claude Code**: `claude mcp add --transport http reconciliations https://reconciliations.dev-zizo.workers.dev/mcp --header "Authorization: Bearer <MCP_KEY>"`
- Check a deployment: `node scripts/mcp-check.mjs https://reconciliations.dev-zizo.workers.dev <MCP_KEY>`

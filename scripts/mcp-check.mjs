// Quick check of a deployed MCP endpoint: node scripts/mcp-check.mjs <base-url> <MCP_KEY>
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
const [base, key] = process.argv.slice(2);
const client = new Client({ name: 'check', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
console.log('tools:', (await client.listTools()).tools.map((t) => t.name).join(', '));
const r = await client.callTool({ name: 'recon_list_branches', arguments: {} });
console.log('branches:', r.isError ? 'ERROR' : 'ok', r.content[0].text.split('\n').slice(0, 4).join(' | '));
const s = await client.callTool({ name: 'recon_summary', arguments: { date_from: '2026-01-01', date_to: '2026-12-31' } });
console.log('summary:', s.isError ? 'ERROR ' + s.content[0].text : 'ok');
const bad = await client.callTool({ name: 'recon_get_reconciliation', arguments: { number: 'x' } });
console.log('invalid args → tool error:', bad.isError === true);
await client.close();

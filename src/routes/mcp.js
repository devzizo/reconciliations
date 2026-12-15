import crypto from 'node:crypto';
import express from 'express';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { sha256Hex } from '../auth.js';
import { createMcpFactory } from '../mcp.js';

/**
 * Read-only MCP endpoint (Streamable HTTP, stateless) for querying reconciliations.
 *   POST /mcp          with  Authorization: Bearer <MCP_KEY>   (Claude Code, Claude Desktop, other clients)
 *   POST /mcp/<MCP_KEY>                                         (claude.ai custom connector: URL only)
 * Without MCP_KEY set, the endpoint is switched off. 10 wrong keys per address in 15 minutes → blocked.
 */
const MAX_FAILURES = 10;

export function mcpRoutes({ db, audit, config, matches }) {
  const r = express.Router();
  const body = express.json({ limit: '1mb' });

  const deny = (res, status, message) => res.status(status).set('WWW-Authenticate', 'Bearer realm="reconciliations"')
    .json({ jsonrpc: '2.0', id: null, error: { code: -32001, message } });

  async function handle(req, res, presented) {
    if (!config.mcpKey) return deny(res, 503, 'MCP is not enabled on this server (MCP_KEY is not set).');
    const since = new Date(Date.now() - 15 * 60_000).toISOString();
    if ((await db.get("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'mcp.denied' AND ip = ? AND at > ?", req.ip ?? '', since)).n >= MAX_FAILURES) {
      return deny(res, 429, 'Too many wrong keys. Try again in 15 minutes.');
    }
    const ok = crypto.timingSafeEqual(Buffer.from(sha256Hex(String(presented ?? '')), 'hex'), Buffer.from(sha256Hex(config.mcpKey), 'hex'));
    if (!ok) {
      await audit.record({ req, action: 'mcp.denied' });
      return deny(res, 401, 'Invalid or missing MCP key.');
    }
    const baseUrl = config.publicBaseUrl ?? `${req.protocol}://${req.get('host')}`;
    const handler = createMcpHandler(createMcpFactory({ db, matches, baseUrl }));
    await toNodeHandler(handler)(req, res, req.body);
  }

  const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(req.get('authorization') ?? '')?.[1];
  r.all('/mcp', body, (req, res) => handle(req, res, bearer(req)));
  r.all('/mcp/:key', body, (req, res) => handle(req, res, req.params.key));
  return r;
}

// mcp.js — MCP client manager. stdio and http transports; https not enforced.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const CONNECT_TIMEOUT = 20000;

const sanitize = (s) => String(s).toLowerCase().replaceAll(/[^a-z0-9_-]/g, '_');

export class McpManager {
  constructor(broadcast) {
    this.broadcast = broadcast;
    this.clients = new Map(); // name -> {client, transport, def}
    this.status = new Map(); // name -> {state, tools, error}
  }

  statusMap() {
    const out = {};
    for (const [name, st] of this.status) out[name] = st;
    return out;
  }

  toolDefs() {
    const defs = [];
    for (const [name, st] of this.status) {
      for (const t of st.tools || []) {
        defs.push({
          name: `mcp__${sanitize(name)}__${sanitize(t.name)}`,
          description: `[MCP ${name}] ${t.description || t.name}`,
          parameters: t.inputSchema || { type: 'object', properties: {} },
          _mcp: { server: name, tool: t.name },
        });
      }
    }
    return defs;
  }

  async connectAll(defs) {
    const jobs = [];
    for (const [name, def] of Object.entries(defs || {})) {
      jobs.push(this.connect(name, def).catch(() => { /* status records the error */ }));
    }
    await Promise.allSettled(jobs);
  }

  async connect(name, def) {
    await this.disconnect(name);
    const client = new Client({ name: 'librecode', version: '0.1.0' }, { capabilities: {} });
    let transport;
    if (def.transport === 'stdio') {
      // stdio servers are user-configured, trusted software and run under the
      // harness account (spec: the agent *account* governs the agent's own shell/file tools).
      transport = new StdioClientTransport({
        command: def.command,
        args: def.args || [],
        env: { ...getDefaultEnv(), ...(def.env || {}) },
      });
    } else {
      // http allowed as-is — no https requirement, local/plain endpoints are first-class.
      transport = new StreamableHTTPClientTransport(new URL(def.url), {
        requestInit: def.headers ? { headers: def.headers } : undefined,
      });
    }
    try {
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT, `connect ${name}`);
      const { tools } = await withTimeout(client.listTools(), CONNECT_TIMEOUT, `listTools ${name}`);
      this.clients.set(name, { client, transport, def });
      this.status.set(name, {
        state: 'connected',
        tools: (tools || []).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
        error: null,
      });
    } catch (e) {
      try { await client.close(); } catch { /* ignore */ }
      this.status.set(name, { state: 'error', tools: [], error: String(e?.message || e) });
    }
    this.broadcast({ type: 'mcp.status', status: this.statusMap() });
  }

  async disconnect(name) {
    const entry = this.clients.get(name);
    if (entry) {
      try { await entry.client.close(); } catch { /* ignore */ }
      this.clients.delete(name);
    }
  }

  async reconnectAll(defs) {
    for (const name of [...this.clients.keys()]) await this.disconnect(name);
    this.status.clear();
    await this.connectAll(defs);
  }

  // `signal` (the session's stop) cancels the request from this side and
  // notifies the server; without it a stop would sit out a long tool call
  // with the session stuck on "stopping"
  async call(name, toolName, args, { signal } = {}) {
    const entry = this.clients.get(name);
    if (!entry) throw new Error(`MCP server "${name}" is not connected`);
    try {
      const res = await entry.client.callTool({ name: toolName, arguments: args ?? {} }, undefined, signal ? { signal } : undefined);
      const content = Array.isArray(res?.content) ? res.content : [];
      const text = content.map((c) => (c?.type === 'text' ? c.text : JSON.stringify(c))).join('\n');
      return { ok: !res?.isError, text: text || '(empty result)' };
    } catch (e) {
      // a cancelled request is the operator's stop, not a transport failure:
      // the server's status stays what it was
      if (!signal?.aborted) {
        // transport-level failure: surface it in the status map instead of leaving a
        // stale "connected" badge
        const prev = this.status.get(name) || { tools: [] };
        this.status.set(name, { ...prev, state: 'error', error: String(e?.message || e) });
        this.broadcast({ type: 'mcp.status', status: this.statusMap() });
      }
      throw e;
    }
  }
}

function withTimeout(promise, ms, what) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms)),
  ]);
}

// a sane default env for stdio servers (PATH, HOME, TMPDIR, LANG)
function getDefaultEnv() {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'http_proxy', 'https_proxy', 'no_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'];
  const env = {};
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return env;
}

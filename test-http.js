import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

const fixture = new McpServer({ name: 'fixture', version: '1.0.0' });
fixture.tool('ping', () => ({ content: [{ type: 'text', text: 'pong' }] }));
if (process.argv[2] === '--stdio') {
  await fixture.connect(new StdioServerTransport());
} else {
  const home = await mkdtemp(join(tmpdir(), 'mcp-on-demand-'));
  const state = join(home, '.mcp-on-demand');
  const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
  await fixture.connect(transport);
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer fixture') {
      res.writeHead(401).end();
      return;
    }
    void transport.handleRequest(req, res);
  }).listen(0, '127.0.0.1');
  let manager;
  try {
    await once(server, 'listening');
    await mkdir(state);
    const http = { type: 'http', url: `http://127.0.0.1:${server.address().port}/mcp`, headers: { Authorization: 'Bearer fixture' } };
    const configs = {
      http,
      stdio: { command: process.execPath, args: ['test-http.js', '--stdio'] },
      invalid: { type: 'http', url: 'file:///invalid' },
      unauthorized: { ...http, headers: {} }
    };
    await writeFile(join(state, 'mcp-configs.json'), JSON.stringify(configs), { mode: 0o600 });
    const env = { ...process.env, HOME: home, MCP_ON_DEMAND_PORT: '0' };
    const run = async (...args) => JSON.parse((await promisify(execFile)(process.execPath, ['src/session-cli.js', ...args], { env, timeout: 15000 })).stdout);
    manager = spawn(process.execPath, ['src/session-manager.js'], { env });
    const ready = new Promise((resolve, reject) => {
      let output = '';
      manager.stdout.on('data', chunk => {
        output += chunk;
        if (output.includes('Session info:')) resolve();
      });
      manager.once('error', reject);
      manager.once('exit', code => reject(new Error(`Manager exited before ready: ${code}`)));
    });
    const timer = setTimeout(() => manager.kill(), 5000);
    try { await ready; } finally { clearTimeout(timer); }
    await assert.rejects(run('start', 'invalid'), /http or https URL/);
    await assert.rejects(run('start', 'unauthorized'), /401/);
    for (const name of ['http', 'stdio']) {
      assert.equal((await run('start', name)).tools[0].name, 'ping');
      assert.equal((await run('call', name, 'ping', '{}')).result.content[0].text, 'pong');
      await run('stop', name);
    }
    assert.deepEqual((await run('list')).sessions, []);
    console.log('HTTP auth, discovery, call, stop, invalid config, and legacy stdio passed');
  } finally {
    if (manager && manager.exitCode === null && manager.signalCode === null && manager.pid) {
      const exited = once(manager, 'exit');
      manager.kill();
      await exited;
    }
    await transport.close();
    server.close();
    await rm(home, { recursive: true, force: true });
  }
}

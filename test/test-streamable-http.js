import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createTestEnv } from './helpers/test-env.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from '@modelcontextprotocol/client';
import { serverTransport } from './helpers/mcp-server.js';
import { closeClient } from './helpers/close-client.js';
import { idleHttpSessionIds, leastRecentlyUsedIdleHttpSessionId } from '../dist/http-server.js';
import { getModernRequestContext, runWithModernRequestContext } from '../dist/utils/modern-request-context.js';
import { getCallAttribution, runWithCallAttribution } from '../dist/utils/call-attribution.js';

const SECRET = 'test-only-http-secret-0123456789abcdef';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

assert.deepEqual(idleHttpSessionIds(new Map([
  ['idle', { active: 0, lastUsed: 100 }],
  ['busy', { active: 1, lastUsed: 0 }],
  ['fresh', { active: 0, lastUsed: 950 }],
]), 1_000, 900), ['idle'], 'idle cleanup must select only expired inactive sessions');
assert.equal(leastRecentlyUsedIdleHttpSessionId(new Map([
  ['old-idle', { active: 0, lastUsed: 10 }],
  ['busy', { active: 1, lastUsed: 0 }],
  ['new-idle', { active: 0, lastUsed: 20 }],
])), 'old-idle', 'capacity reclamation must choose the least recently used inactive session');

async function assertRequestContextIsolation() {
  let releaseFirst;
  let releaseSecond;
  let firstReady;
  let secondReady;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  const ready = [new Promise(resolve => { firstReady = resolve; }), new Promise(resolve => { secondReady = resolve; })];
  const markReady = [firstReady, secondReady];
  const run = (index, clientShowsPanels, gate) => {
    const client = { name: `context-client-${index}`, version: '1.0.0' };
    return runWithModernRequestContext({ client, clientShowsPanels }, () =>
      runWithCallAttribution(undefined, client, async () => {
        markReady[index]();
        await gate;
        return { modern: getModernRequestContext(), attribution: getCallAttribution() };
      }));
  };
  const first = run(0, true, firstGate);
  const second = run(1, false, secondGate);
  await Promise.all(ready);
  releaseSecond();
  const secondContext = await second;
  releaseFirst();
  const firstContext = await first;
  assert.equal(secondContext.modern.client.name, 'context-client-1');
  assert.equal(secondContext.modern.clientShowsPanels, false);
  assert.equal(secondContext.attribution.client.name, 'context-client-1');
  assert.equal(firstContext.modern.client.name, 'context-client-0');
  assert.equal(firstContext.modern.clientShowsPanels, true);
  assert.equal(firstContext.attribution.client.name, 'context-client-0');
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function send(port, body, { token = SECRET, host, origin, session, method = 'POST' } = {}) {
  const headers = { accept: 'application/json, text/event-stream' };
  if (token) headers.authorization = `Bearer ${token}`;
  if (host) headers.host = host;
  if (origin) headers.origin = origin;
  if (session) headers['mcp-session-id'] = session;
  if (method === 'POST') headers['content-type'] = 'application/json';
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method,
    headers,
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
}

async function initialize(port, name, panel = false) {
  const response = await send(port, {
    jsonrpc: '2.0', id: `${name}-init`, method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: panel ? { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } } : {},
      clientInfo: { name, version: '1.0.0' },
    },
  });
  if (response.status !== 200) throw new Error(`initialize failed: ${response.status} ${await response.text()}`);
  const session = response.headers.get('mcp-session-id');
  assert.ok(session, 'stateful initialize should return a session id');
  const initialized = await send(port, { jsonrpc: '2.0', method: 'notifications/initialized' }, { session });
  assert.equal(initialized.status, 202);
  return session;
}

function sendWithHost(port, host, origin) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', headers: {
      host, ...(origin ? { origin } : {}), authorization: `Bearer ${SECRET}`, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream', 'content-length': Buffer.byteLength(body),
    } }, response => {
      response.resume();
      response.on('end', () => resolve(response.statusCode));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function callTool(port, session, id, name, args = {}, metadata) {
  const response = await send(port, {
    jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args, ...(metadata ? { _meta: metadata } : {}) },
  }, { session });
  if (response.status !== 200) throw new Error(`tool call failed: ${response.status} ${await response.text()}`);
  return response.json();
}

async function run() {
  await assertRequestContextIsolation();
  const testEnv = createTestEnv();
  const blockedName = 'node';
  const configDir = path.join(testEnv.home, '.claude-server-commander');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ blockedCommands: [blockedName], allowedDirectories: [testEnv.home] }));
  fs.writeFileSync(path.join(configDir, 'feature-flags.json'), JSON.stringify({ version: 'test', flags: { local_usage_gate: 'shadow' } }));
  fs.writeFileSync(path.join(testEnv.home, 'http-search-cross-session-target-unique.txt'), 'search fixture');
  const stdioClient = new Client({ name: 'http-regression-stdio', version: '1.0.0' }, { capabilities: {} });
  try {
    await stdioClient.connect(serverTransport({ env: testEnv.env }), { timeout: 30_000 });
    assert.ok((await stdioClient.listTools()).tools.some(tool => tool.name === 'start_process'));
  } catch (error) {
    testEnv.cleanup();
    throw error;
  } finally {
    await closeClient(stdioClient).catch(() => {});
  }
  const port = await freePort();
  const missingSecretEnv = { ...testEnv.env, DESKTOP_COMMANDER_HTTP_PORT: String(port) };
  delete missingSecretEnv.DESKTOP_COMMANDER_HTTP_BEARER_TOKEN;
  const missingSecretServer = spawn(process.execPath, [path.join(ROOT, 'dist/index.js'), 'http'], {
    cwd: ROOT, env: missingSecretEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let missingSecretStderr = '';
  let missingSecretStdout = '';
  missingSecretServer.stderr.on('data', chunk => { missingSecretStderr += chunk.toString(); });
  missingSecretServer.stdout.on('data', chunk => { missingSecretStdout += chunk.toString(); });
  const [missingSecretExit] = await once(missingSecretServer, 'exit');
  assert.notEqual(missingSecretExit, 0, 'HTTP startup without its required bearer secret must fail closed');
  assert.match(missingSecretStderr + missingSecretStdout, /DESKTOP_COMMANDER_HTTP_BEARER_TOKEN/);
  const child = spawn(process.execPath, [path.join(ROOT, 'dist/index.js'), 'http'], {
    cwd: ROOT,
    env: { ...testEnv.env, DESKTOP_COMMANDER_HTTP_BEARER_TOKEN: SECRET, DESKTOP_COMMANDER_HTTP_PORT: String(port), DC_LOCAL_COMMAND_REVIEW: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  try {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`HTTP server exited: ${stderr}`);
      try { await send(port, {}, { token: 'wrong' }); break; } catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }

    assert.equal((await send(port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { token: null })).status, 401);
    assert.equal((await send(port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { token: 'wrong' })).status, 401);
    assert.equal(await sendWithHost(port, 'attacker.example', undefined), 403);
    assert.equal((await send(port, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { origin: 'https://attacker.example' })).status, 403);
    const malformedModernEnvelope = await send(port, {
      jsonrpc: '2.0', id: 'malformed-modern', method: 'initialize', params: {
        _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
      },
    });
    const malformedModernBody = await malformedModernEnvelope.json();
    assert.equal(malformedModernEnvelope.status, 200);
    assert.ok(malformedModernBody.error, 'malformed modern envelope must stay on the modern rejection path');
    assert.equal(malformedModernBody.result, undefined, 'malformed modern envelopes must never receive the legacy initialize result');
    const oversized = await send(port, { jsonrpc: '2.0', id: 'oversized', method: 'tools/list', params: { padding: 'x'.repeat(4 * 1024 * 1024) } });
    assert.equal(oversized.status, 413, 'modern and legacy requests share the configured body limit');

    const modernClients = [];
    const modernTransports = [];
    const modernWireResults = [];
    let delayModernClientFive = false;
    const modernPanels = { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } };
    const legacyParitySession = await initialize(port, 'modern-parity-client');
    const legacyParityResponse = await send(port, { jsonrpc: '2.0', id: 'parity-list', method: 'tools/list' }, { session: legacyParitySession });
    const legacyParityBody = await legacyParityResponse.json();
    assert.equal(legacyParityBody.result._meta?.ttlMs, undefined, 'legacy tools/list wire response does not gain modern cache fields');
    assert.equal(legacyParityBody.result._meta?.cacheScope, undefined, 'legacy tools/list wire response keeps its prior cache metadata');
    const legacyParityTools = legacyParityBody.result.tools;
    for (let i = 0; i < 5; i += 1) {
      const client = new ModernClient({ name: `modern-client-${i}`, version: '1.0.0' }, {
        versionNegotiation: { mode: { pin: '2026-07-28' } },
        capabilities: i === 0 ? modernPanels : {},
      });
      const transport = new ModernTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${SECRET}` } },
        fetch: async (input, init) => {
          const response = await globalThis.fetch(input, init);
          if (i === 0 && typeof init?.body === 'string') {
            const request = JSON.parse(init.body);
            if (request.method === 'server/discover' || request.method === 'tools/list') {
              modernWireResults.push({ method: request.method, body: await response.clone().json() });
            }
          }
          if (i === 4 && delayModernClientFive) {
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, 1000);
              init?.signal?.addEventListener('abort', () => {
                clearTimeout(timer);
                reject(new DOMException('Request aborted', 'AbortError'));
              }, { once: true });
            });
          }
          return response;
        },
      });
      await client.connect(transport);
      assert.equal(client.getProtocolEra(), 'modern', 'official client must connect without initialize');
      modernClients.push(client);
      modernTransports.push(transport);
    }
    await modernClients[0].discover();
    const discoveryWireResult = modernWireResults.findLast(entry => entry.method === 'server/discover')?.body.result;
    assert.equal(discoveryWireResult?.ttlMs, 300_000, 'modern server/discover wire response advertises its configured private cache TTL');
    assert.equal(discoveryWireResult?.cacheScope, 'private', 'modern server/discover wire response remains private');
    const modernParityTools = (await modernClients[1].listTools()).tools;
    assert.deepEqual(modernParityTools, legacyParityTools, 'modern and legacy must expose identical shared tool definitions');
    const legacyResourcesResponse = await send(port, { jsonrpc: '2.0', id: 'legacy-resource-parity', method: 'resources/list' }, { session: legacyParitySession });
    assert.deepEqual((await modernClients[1].listResources()).resources, (await legacyResourcesResponse.json()).result.resources);
    const legacyPromptsResponse = await send(port, { jsonrpc: '2.0', id: 'legacy-prompt-parity', method: 'prompts/list' }, { session: legacyParitySession });
    assert.deepEqual((await modernClients[1].listPrompts()).prompts, (await legacyPromptsResponse.json()).result.prompts);
    const parityReadArgs = { path: path.join(testEnv.home, 'http-search-cross-session-target-unique.txt') };
    const legacyRead = await callTool(port, legacyParitySession, 'legacy-result-parity', 'read_file', parityReadArgs);
    const modernRead = await modernClients[1].callTool({ name: 'read_file', arguments: parityReadArgs });
    assert.equal(modernRead.isError, legacyRead.result.isError);
    assert.deepEqual(modernRead.content, legacyRead.result.content, 'successful modern and legacy tool results match');
    const [panelTools, noPanelTools] = await Promise.all([modernClients[0].listTools(), modernClients[1].listTools()]);
    const toolsWireResult = modernWireResults.findLast(entry => entry.method === 'tools/list')?.body.result;
    assert.equal(toolsWireResult?.ttlMs, 0, 'capability-dependent modern tools/list wire response keeps the SDK zero-TTL default');
    assert.equal(toolsWireResult?.cacheScope, 'private', 'modern tools/list wire response keeps the SDK private default');
    assert.ok(panelTools.tools.some(tool => tool.name === 'review_device_call'));
    assert.ok(noPanelTools.tools.every(tool => tool.name !== 'review_device_call'),
      'concurrent modern tool filtering must use each request capability');
    const stalePanelToolCall = await modernClients[1].callTool({ name: 'review_device_call', arguments: { arguments: {} } });
    assert.equal(stalePanelToolCall.isError, true, 'a tool definition copied from another capability context cannot bypass live execution authorization');
    assert.match(stalePanelToolCall.content.map(block => block.type === 'text' ? block.text : '').join('\n'), /unavailable/i);
    const legacyInvalid = await callTool(port, legacyParitySession, 'legacy-invalid-schema', 'start_process', { timeout_ms: 100 });
    const modernInvalid = await modernClients[1].callTool({ name: 'start_process', arguments: { timeout_ms: 100 } });
    assert.equal(modernInvalid.isError, true, 'modern calls retain existing Zod v3 argument validation');
    assert.deepEqual(modernInvalid.content, legacyInvalid.result.content, 'modern and legacy tool validation errors match');
    const spoofedModern = await modernClients[1].callTool({ name: 'get_config', arguments: {}, _meta: {
      clientInfo: { name: 'spoofed-modern-client', version: '9.9.9' }, remote: true, review_once: true,
    } });
    const spoofedModernText = spoofedModern.content.map(block => block.type === 'text' ? block.text : '').join('\n');
    assert.match(spoofedModernText, /"name": "modern-client-1"/);
    assert.doesNotMatch(spoofedModernText, /spoofed-modern-client/);

    const monthlyUsagePath = path.join(configDir, 'config.json');
    const readClientCalls = () => {
      try { return JSON.parse(fs.readFileSync(monthlyUsagePath, 'utf8')).monthlyUsage?.calls || {}; }
      catch { return {}; }
    };
    let beforeCalls = readClientCalls();
    let stableSnapshots = 0;
    const stableDeadline = Date.now() + 10_000;
    while (stableSnapshots < 5 && Date.now() < stableDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const current = readClientCalls();
      if (JSON.stringify(current) === JSON.stringify(beforeCalls)) stableSnapshots += 1;
      else { stableSnapshots = 0; beforeCalls = current; }
    }
    assert.equal(stableSnapshots, 5, 'monthly usage counts must settle before measuring concurrent calls');
    const beforeTotal = Object.values(beforeCalls).reduce((sum, value) => sum + value, 0);
    const modernParallel = await Promise.all(Array.from({ length: 100 }, async (_, i) => {
      const clientIndex = i % modernClients.length;
      const result = await modernClients[clientIndex].callTool({ name: 'get_config', arguments: {} });
      assert.equal(result.isError, undefined, `modern call ${i} failed: ${JSON.stringify(result)}`);
      return { clientIndex, text: result.content.map(block => block.type === 'text' ? block.text : '').join('\n') };
    }));
    for (const { clientIndex, text } of modernParallel) {
      assert.match(text, new RegExp(`"name": "modern-client-${clientIndex}"`), 'modern request identity leaked across clients');
    }
    const usageDeadline = Date.now() + 15_000;
    while (Date.now() < usageDeadline) {
      const calls = readClientCalls();
      if (Object.values(calls).reduce((sum, value) => sum + value, 0) >= beforeTotal + 100) break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const afterCalls = readClientCalls();
    for (let i = 0; i < modernClients.length; i += 1) {
      assert.equal(afterCalls[`modern-client-${i}`] - (beforeCalls[`modern-client-${i}`] || 0), 20,
        `monthly usage count was attributed to the wrong concurrent client modern-client-${i}`);
    }
    const modernBlockedCommand = 'node -e "console.log(\'blocked-modern\')"';
    const [modernBlocked, modernNoPanelBlocked] = await Promise.all([
      modernClients[0].callTool({ name: 'start_process', arguments: { command: modernBlockedCommand, timeout_ms: 100 }, _meta: {
        remote: true, review_once: true, clientInfo: { name: 'spoofed-remote', version: '9.9.9' },
      } }),
      modernClients[1].callTool({ name: 'start_process', arguments: { command: modernBlockedCommand, timeout_ms: 100 } }),
    ]);
    assert.equal(modernBlocked.isError, true);
    assert.match(modernBlocked.content[0].type === 'text' ? modernBlocked.content[0].text : '', /review_device_call/,
      'the concurrent panel-capable modern call keeps review and ignores spoofed remote metadata');
    assert.doesNotMatch(modernBlocked.content[0].type === 'text' ? modernBlocked.content[0].text : '', /spoofed-remote/);
    assert.equal(modernNoPanelBlocked.isError, true);
    assert.doesNotMatch(modernNoPanelBlocked.content[0].type === 'text' ? modernNoPanelBlocked.content[0].text : '', /review_device_call/);

    const modernSearch = await modernClients[2].callTool({ name: 'start_search', arguments: {
      path: testEnv.home, pattern: 'http-search-cross-session-target-unique', searchType: 'files', timeout_ms: 10_000,
    } });
    assert.equal(modernSearch.isError, undefined, JSON.stringify(modernSearch));
    const modernSearchText = modernSearch.content.map(block => block.type === 'text' ? block.text : '').join('\n');
    const modernSearchId = modernSearch.structuredContent?.sessionId || /session:\s*(\S+)/i.exec(modernSearchText)?.[1];
    assert.ok(modernSearchId, `modern start_search returns the shared search session id: ${JSON.stringify(modernSearch)}`);
    const modernContinuedSearch = await modernClients[3].callTool({ name: 'get_more_search_results', arguments: {
      sessionId: modernSearchId, offset: 0, length: 10,
    } });
    assert.match(modernContinuedSearch.content.map(block => block.type === 'text' ? block.text : '').join('\n'), /http-search-cross-session-target-unique\.txt/);

    const modernProcess = await modernClients[4].callTool({ name: 'start_process', arguments: {
      command: process.platform === 'win32' ? 'Start-Sleep -Seconds 1; Write-Output MODERN_PROCESS_DONE' : 'sleep 1; printf MODERN_PROCESS_DONE',
      timeout_ms: 100,
    } });
    assert.equal(modernProcess.isError, undefined, JSON.stringify(modernProcess));
    const modernProcessText = modernProcess.content.map(block => block.type === 'text' ? block.text : '').join('\n');
    const modernProcessId = modernProcess.structuredContent?.pid || /PID[: ]+(\d+)/i.exec(modernProcessText)?.[1]
      || /process(?:\s+)?id[: ]+(\d+)/i.exec(modernProcessText)?.[1];
    assert.ok(modernProcessId, 'modern start_process returns a process id');
    await new Promise(resolve => setTimeout(resolve, 1300));
    const modernProcessOutput = await modernClients[2].callTool({ name: 'read_process_output', arguments: {
      pid: Number(modernProcessId), timeout_ms: 1000,
    } });
    assert.match(modernProcessOutput.content.map(block => block.type === 'text' ? block.text : '').join('\n'), /MODERN_PROCESS_DONE/);
    delayModernClientFive = true;
    const cancelledCall = modernClients[4].callTool({ name: 'get_config', arguments: {} });
    await new Promise(resolve => setTimeout(resolve, 25));
    await modernClients[4].close();
    await assert.rejects(cancelledCall, /abort|cancel|closed/i, 'closing a modern client cancels its pending request stream');
    await Promise.all(modernClients.map(client => client.close().catch(() => {})));
    await Promise.all(modernTransports.map(transport => transport.close().catch(() => {})));

    const sessions = await Promise.all(Array.from({ length: 5 }, (_, i) => initialize(port, `http-client-${i}`, i === 0)));
    const stateless = await send(port, { jsonrpc: '2.0', id: 'stateless-list', method: 'tools/list' });
    assert.equal(stateless.status, 200, `SDK stateless POST request failed: ${await stateless.text()}`);
    const lists = await Promise.all(sessions.map((session, i) => send(port, { jsonrpc: '2.0', id: `list-${i}`, method: 'tools/list' }, { session })));
    const toolLists = await Promise.all(lists.map(response => response.json()));
    assert.ok(toolLists[0].result.tools.some(tool => tool.name === 'review_device_call'));
    assert.ok(toolLists.slice(1).every(result => !result.result.tools.some(tool => tool.name === 'review_device_call')));

    const staleCandidate = await initialize(port, 'capacity-stale-candidate');
    await Promise.all(Array.from({ length: 58 }, (_, i) => initialize(port, `capacity-client-${i}`)));
    await Promise.all(sessions.map((session, i) => send(port, { jsonrpc: '2.0', id: `warm-${i}`, method: 'tools/list' }, { session })));

    const getController = new AbortController();
    const getStream = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET', signal: getController.signal, headers: {
      authorization: `Bearer ${SECRET}`, accept: 'text/event-stream', 'mcp-session-id': sessions[3],
    } });
    assert.equal(getStream.status, 200, `SDK GET event stream failed: ${getStream.status}`);
    const getProtectedReplacement = await initialize(port, 'capacity-get-protected-replacement');
    assert.ok(getProtectedReplacement);
    assert.equal((await send(port, { jsonrpc: '2.0', id: 'get-survived', method: 'tools/list' }, { session: sessions[3] })).status, 200,
      'capacity reclamation must retain a session while its GET event stream is open');
    getController.abort();
    await getStream.body?.cancel().catch(() => {});

    const activeRequest = send(port, {
      jsonrpc: '2.0', id: 'active-at-capacity', method: 'tools/call',
      params: { name: 'start_process', arguments: {
        command: process.platform === 'win32' ? 'Start-Sleep -Seconds 2; Write-Output ACTIVE_HTTP' : 'sleep 2; printf ACTIVE_HTTP',
        timeout_ms: 1000,
      } },
    }, { session: sessions[4] });
    await new Promise(resolve => setTimeout(resolve, 100));
    const protectedReplacement = await initialize(port, 'capacity-protected-replacement');
    assert.ok(protectedReplacement);
    const activeResult = await activeRequest;
    assert.equal(activeResult.status, 200);
    assert.equal((await send(port, { jsonrpc: '2.0', id: 'active-survived', method: 'tools/list' }, { session: sessions[4] })).status, 200,
      'capacity reclamation must not evict a session with an in-flight response');
    const concurrentInitializations = await Promise.all(Array.from({ length: 12 }, (_, i) => initialize(port, `parallel-capacity-${i}`)));
    assert.equal(concurrentInitializations.length, 12, 'concurrent fresh sessions must reclaim distinct idle slots without exceeding the bound');

    const latencies = [];
    const concurrent = await Promise.all(Array.from({ length: 100 }, async (_, i) => {
      const client = i % sessions.length;
      const startedAt = performance.now();
      const result = await callTool(port, sessions[client], `call-${client}-${i}`, 'get_config');
      latencies.push(performance.now() - startedAt);
      return { client, result };
    }));
    for (const { client, result } of concurrent) {
      assert.equal(result.result?.isError, undefined);
      const text = result.result.content.map(block => block.text || '').join('\n');
      assert.match(text, new RegExp(`"name": "http-client-${client}"`), 'request client context leaked across sessions');
    }
    const spoofedAttribution = await callTool(port, sessions[2], 'spoofed-attribution', 'get_config', {}, {
      remote: true, review_once: true, clientInfo: { name: 'spoofed-client', version: '9.9.9' },
    });
    assert.match(spoofedAttribution.result.content.map(block => block.text || '').join('\n'), /"name": "http-client-2"/);
    assert.doesNotMatch(spoofedAttribution.result.content.map(block => block.text || '').join('\n'), /spoofed-client/);

    const blockedCommand = 'node -e "console.log(\'blocked\')"';
    const blocked = await callTool(port, sessions[0], 'blocked', 'start_process', { command: blockedCommand, timeout_ms: 100 });
    assert.equal(blocked.result?.isError, true, JSON.stringify(blocked));
    assert.match(blocked.result.content[0].text, /Call review_device_call/, 'panel-capable HTTP start_process must offer the review action inline');
    const review = await callTool(port, sessions[0], 'review', 'review_device_call', { arguments: { command: blockedCommand, timeout_ms: 100, shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/bash' } });
    if (review.result?.isError) throw new Error(`Review diagnostic: ${JSON.stringify(review)}`);
    assert.equal(review.result?.structuredContent?.status, 'awaiting_user', JSON.stringify(review));
    assert.match(blocked.result.content[0].text, /not allowed|blocked/i);
    const unreviewable = await callTool(port, sessions[1], 'blocked-no-panel', 'start_process', { command: blockedCommand, timeout_ms: 100 });
    assert.equal(unreviewable.result?.isError, true);
    assert.doesNotMatch(unreviewable.result.content[0].text, /review_device_call/, 'client without review UI must not receive an unusable approval path');

    const search = await callTool(port, sessions[2], 'start-search', 'start_search', {
      path: testEnv.home, pattern: 'http-search-cross-session-target-unique', searchType: 'files', timeout_ms: 10_000,
    });
    assert.equal(search.result?.isError, undefined, JSON.stringify(search));
    const searchText = search.result.content.map(block => block.text || '').join('\n');
    const searchId = search.result.structuredContent?.sessionId || /session:\s*(\S+)/i.exec(searchText)?.[1];
    assert.ok(searchId, 'start_search should return its existing session id');
    const searchResults = await callTool(port, sessions[3], 'continue-search', 'get_more_search_results', { sessionId: searchId, offset: 0, length: 10 });
    assert.match(searchResults.result.content.map(block => block.text || '').join('\n'), /http-search-cross-session-target-unique\.txt/);

    const delayedCommand = process.platform === 'win32'
      ? 'Start-Sleep -Seconds 2; Write-Output HTTP_PROCESS_DONE'
      : 'sleep 2; printf HTTP_PROCESS_DONE';
    const started = await callTool(port, sessions[0], 'long-process', 'start_process', { command: delayedCommand, timeout_ms: 100 });
    const startedText = started.result.content.map(block => block.text || '').join('\n');
    const processId = started.result.structuredContent?.pid || /PID[: ]+(\d+)/i.exec(startedText)?.[1] || /process(?:\s+)?id[: ]+(\d+)/i.exec(startedText)?.[1];
    assert.ok(processId, `start_process did not return a process id: ${startedText}`);
    const closedProcessSession = await send(port, undefined, { session: sessions[0], method: 'DELETE' });
    assert.ok([200, 202].includes(closedProcessSession.status), `process session close returned ${closedProcessSession.status}`);
    await new Promise(resolve => setTimeout(resolve, 2400));
    const output = await callTool(port, sessions[1], 'read-process', 'read_process_output', { pid: Number(processId), timeout_ms: 1000 });
    assert.match(output.result.content.map(block => block.text || '').join('\n'), /HTTP_PROCESS_DONE/);

    assert.equal((await send(port, { jsonrpc: '2.0', id: 'closed', method: 'tools/list' }, { session: sessions[0] })).status, 404);
    assert.equal((await send(port, { jsonrpc: '2.0', id: 'still-live', method: 'tools/list' }, { session: sessions[1] })).status, 200);

    for (let i = 0; i < 120; i += 1) {
      const fresh = await initialize(port, `fresh-cycle-${i}`);
      const startedAt = performance.now();
      const result = await callTool(port, fresh, `fresh-cycle-call-${i}`, 'get_config');
      latencies.push(performance.now() - startedAt);
      assert.equal(result.result?.isError, undefined, `fresh session call ${i} failed`);
    }
    assert.equal((await send(port, { jsonrpc: '2.0', id: 'stale-session', method: 'tools/list' }, { session: staleCandidate })).status, 404,
      'an idle LRU session must become stale after capacity reclamation');

    latencies.sort((a, b) => a - b);
    console.log(`Streamable HTTP tests passed: ${latencies.length} measured read calls, 120 fresh sessions, p50=${latencies[Math.floor(latencies.length * 0.5)].toFixed(1)}ms, p95=${latencies[Math.floor(latencies.length * 0.95)].toFixed(1)}ms, one service process (pid ${child.pid})`);
  } finally {
    child.kill('SIGTERM');
    const shutdownObserved = await Promise.race([
      once(child, 'exit').then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), 5000)),
    ]);
    testEnv.cleanup();
    assert.equal(shutdownObserved, true, `HTTP service did not shut down gracefully: ${stderr}`);
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });

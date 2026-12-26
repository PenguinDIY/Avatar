import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';

import { AvatarKernel } from '../src/kernel.js';
import { createAvatarServer } from '../src/server.js';

const CONFIG = {
  name: 'TestAvatar',
  model: { url: '/models/TestAvatar/TestAvatar.model3.json', zoom: 1 },
  defaultExpression: 'Normal',
  actions: [
    { name: 'smile', type: 'expression', target: 'Smile', description: 'smile' },
    { name: 'wave', type: 'motion', target: 'TapBody', index: 0, description: 'wave' },
  ],
  speech: { bubble: true },
};

function wavBuffer(seconds = 0.05, rate = 8000) {
  const samples = Math.max(1, Math.floor(seconds * rate));
  const dataSize = samples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

function fakeResponse() {
  const writes = [];
  return {
    writes,
    writableEnded: false,
    destroyed: false,
    write(chunk) {
      writes.push(String(chunk));
      return true;
    },
    end() {
      this.writableEnded = true;
    },
  };
}

function serverEvents(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next(name, timeoutMs = 2000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (raw.startsWith(':')) continue;
          let event = 'message';
          const dataLines = [];
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (event === name) return JSON.parse(dataLines.join('\n'));
          continue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`timed out waiting for SSE ${name}`);
        const chunk = await Promise.race([
          reader.read(),
          new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for SSE ${name}`)), remaining)),
        ]);
        if (chunk.done) throw new Error('SSE stream ended');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel() {
      return reader.cancel();
    },
  };
}

async function startServer(t) {
  const kernel = new AvatarKernel({ config: CONFIG });
  const server = createAvatarServer({ kernel });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { kernel, server, base: `http://127.0.0.1:${server.address().port}` };
}

test('display control requires an explicit local non-browser request and a valid mode', async t => {
  const { base } = await startServer(t);
  const post = (mode, headers) => fetch(`${base}/api/display`, {
    method: 'POST', headers, body: JSON.stringify({ mode }),
  });
  const control = { 'X-Avatar-Control': '1' };
  assert.equal((await post('desktop', {})).status, 403);
  assert.equal((await post('desktop', { ...control, Origin: 'https://example.org' })).status, 403);
  assert.equal((await post('invalid', control)).status, 400);
  assert.deepEqual(await (await post('web', control)).json(), {
    ok: true, web_ready: 0, display_mode: 'web', desktop_ready: false,
  });
});

function fakeHost() {
  const child = new EventEmitter();
  child.connected = true;
  child.send = message => assert.equal(message, 'show');
  child.disconnect = () => {
    child.connected = false;
    child.exitCode = 0;
    child.emit('exit', 0);
  };
  return child;
}

test('startup standby loads the desktop offstage and only an explicit enter reveals it', async t => {
  const { kernel, server, base } = await startServer(t);
  const screen = fakeResponse();
  const host = fakeHost();
  const select = (mode, standby) => fetch(`${base}/api/display`, {
    method: 'POST', headers: { 'X-Avatar-Control': '1' }, body: JSON.stringify({ mode, standby }),
  });
  server.desktop.launch = (_, id, standby) => {
    assert.equal(standby, true);
    kernel.connect(id, screen);
    kernel.ready(id, { mode: 'desktop', phase: 'hidden', visible: false });
    queueMicrotask(() => host.emit('message', 'ready'));
    return host;
  };
  assert.equal((await select('desktop', 'true')).status, 400);
  assert.equal((await select('desktop', true)).status, 200);
  assert.equal(kernel.health().desktop_ready, true);
  assert.equal(kernel.health().visible, false);
  assert.doesNotMatch(screen.writes.join(''), /event: command/);
  const { id } = await kernel.command({ type: 'enter' });
  assert.equal(screen.writes.filter(data => data.includes('event: command')).length, 1);
  kernel.acknowledge(kernel.primaryClientId, { id, ok: true, visible: true });
  assert.equal(kernel.health().visible, true);
  assert.equal((await select('desktop', true)).status, 200);
  assert.equal(kernel.health().visible, false);
  assert.match(screen.writes.at(-1), /event: standby/);
  assert.equal((await select('desktop', false)).status, 200);
  assert.match(screen.writes.at(-1), /"type":"enter"/);
});

test('switches exclusively after desktop readiness, reuses the host and restores Web', async t => {
  const { kernel, server } = await startServer(t);
  const browser = fakeResponse();
  kernel.connect('web', browser);
  kernel.ready('web', { mode: 'standalone', phase: 'idle', visible: true });
  const host = fakeHost();
  const screen = fakeResponse();
  let starts = 0;
  server.desktop.launch = (_, id) => {
    starts++;
    kernel.connect(id, screen);
    kernel.ready(id, { mode: 'desktop', phase: 'idle', visible: true });
    return host;
  };
  const first = server.desktop.select('desktop');
  const second = server.desktop.select('desktop');
  assert.equal(kernel.state().primary_client, 'web');
  host.emit('message', 'ready');
  await Promise.all([first, second]);
  await server.desktop.select('desktop');
  assert.equal(starts, 1);
  assert.equal(kernel.health().ready_clients, 1);
  assert.equal(kernel.health().web_ready, 1);
  assert.match(browser.writes.join(''), /event: display\ndata: .*"display_mode":"desktop"/);
  const { id } = await kernel.command({ type: 'speak', text: 'hello' });
  assert.match(screen.writes.join(''), /event: command/);
  assert.doesNotMatch(browser.writes.join(''), /event: command/);
  await assert.rejects(server.desktop.select('web'), { status: 409 });
  kernel.acknowledge(kernel.primaryClientId, { id, ok: true });
  await server.desktop.select('web');
  assert.equal(host.connected, false);
  assert.equal(kernel.state().primary_client, 'web');
  await kernel.command({ type: 'ping' });
  assert.match(browser.writes.join(''), /event: command/);
});

test('desktop startup failure or tray exit leaves the browser usable', async t => {
  const { kernel, server } = await startServer(t);
  kernel.connect('web', fakeResponse());
  kernel.ready('web', { mode: 'standalone' });
  let host;
  server.desktop.launch = (_, id) => {
    kernel.connect(id, fakeResponse());
    kernel.ready(id, { mode: 'desktop' });
    host = fakeHost();
    return host;
  };
  const failed = server.desktop.select('desktop');
  host.emit('message', { error: 'WebGL unavailable' });
  await assert.rejects(failed, /WebGL unavailable/);
  assert.equal(kernel.state().primary_client, 'web');
  const pending = server.desktop.select('desktop');
  host.emit('message', 'ready');
  await pending;
  host.disconnect();
  assert.equal(kernel.health().display_mode, 'web');
  assert.equal(kernel.state().primary_client, 'web');
});

test('capabilities describe the model actions', () => {
  const kernel = new AvatarKernel({ config: CONFIG });
  const capabilities = kernel.capabilities();
  assert.deepEqual(capabilities.actions, [
    { name: 'smile', type: 'expression', description: 'smile' },
    { name: 'wave', type: 'motion', description: 'wave' },
  ]);
  assert.equal(capabilities.model.name, 'TestAvatar');
});

test('commands are validated before being queued', async () => {
  const kernel = new AvatarKernel({ config: CONFIG });
  await assert.rejects(() => kernel.command({ type: 'nope' }), (error) => error.status === 400);
  await assert.rejects(() => kernel.command({ type: 'speak' }), (error) => error.status === 400);
  await assert.rejects(() => kernel.command({ type: 'speak', audio: 'not-base64' }), (error) => error.status === 400);
  assert.equal(kernel.queue.length, 0);
});

test('commands wait for a ready client and resolve on acknowledgement', async () => {
  const kernel = new AvatarKernel({ config: CONFIG });
  const waiting = kernel.command({ type: 'enter', force: true }, { wait: true, timeoutMs: 1000 });
  assert.equal(kernel.state().visible, false);
  assert.equal(kernel.state().queued, 1);

  const res = fakeResponse();
  const { clientId } = kernel.connect('client-1', res);
  assert.equal(clientId, 'client-1');
  // Not ready yet: the enter stays queued.
  kernel.ready('client-1', { mode: 'embed', phase: 'hidden', visible: false });
  const writes = res.writes.join('');
  assert.match(writes, /event: command/);
  const payload = JSON.parse(writes.match(/event: command\ndata: (.+)\n\n/)[1]);
  assert.equal(payload.type, 'enter');
  assert.equal(payload.force, true);
  assert.equal(kernel.inflight.size, 1);

  const acknowledged = kernel.acknowledge('client-1', { id: payload.id, ok: true, phase: 'idle', visible: true });
  assert.equal(acknowledged, true);
  const result = await waiting;
  assert.equal(result.status, 'completed');
  assert.equal(kernel.state().visible, true);
  assert.equal(kernel.state().queued, 0);
  res.end();
});

test('a wait timeout leaves an enter queued for the next renderer', async () => {
  const kernel = new AvatarKernel({ config: CONFIG });
  const result = await kernel.command({ type: 'enter', force: true }, { wait: true, timeoutMs: 20 });
  assert.equal(result.status, 'timeout');
  assert.equal(kernel.queue.length, 1);

  const res = fakeResponse();
  kernel.connect('late-client', res);
  kernel.ready('late-client', { mode: 'embed' });
  assert.match(res.writes.join(''), /"type":"enter"/);
  res.end();
});

test('disconnecting a renderer requeues its in-flight command', async () => {
  const kernel = new AvatarKernel({ config: CONFIG });
  const firstRes = fakeResponse();
  const first = kernel.connect('first', firstRes);
  kernel.ready('first', { mode: 'embed' });
  const waiting = kernel.command({ type: 'speak', text: 'hello' }, { wait: true, timeoutMs: 2000 });
  assert.equal(kernel.inflight.size, 1);
  assert.equal(kernel.queue.length, 0);

  first.disconnect();
  assert.equal(kernel.inflight.size, 0);
  assert.equal(kernel.queue.length, 1);

  const secondRes = fakeResponse();
  kernel.connect('second', secondRes);
  kernel.ready('second', { mode: 'embed' });
  const written = secondRes.writes.join('');
  const delivered = JSON.parse(written.match(/event: command\ndata: (.+)\n\n/)[1]);
  assert.equal(delivered.type, 'speak');
  assert.equal(delivered.text, 'hello');
  kernel.acknowledge('second', { id: delivered.id, ok: true, phase: 'idle', visible: true });
  const result = await waiting;
  assert.equal(result.status, 'completed');
});

test('speak audio is stored and served from /api/audio', async (t) => {
  const { kernel, base } = await startServer(t);
  const wav = wavBuffer();
  const result = await kernel.command({ type: 'speak', text: 'hi', audio: wav.toString('base64') });
  assert.equal(result.status, 'queued');
  const command = kernel.queue[0].command;
  assert.match(command.audioUrl, /^\/api\/audio\/a\d+\.wav$/);
  const response = await fetch(`${base}${command.audioUrl}`);
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(bytes, wav);
  assert.equal(kernel.queue[0].command.muted, false);
});

test('HTTP endpoints expose health, state, capabilities and config', async (t) => {
  const { base } = await startServer(t);
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.name, 'Avatar');
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.phase, 'hidden');
  const capabilities = await (await fetch(`${base}/api/capabilities`)).json();
  assert.equal(capabilities.actions.length, 2);
  const config = await (await fetch(`${base}/api/config`)).json();
  assert.equal(config.name, 'TestAvatar');
  const invalid = await fetch(`${base}/api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'unknown' }),
  });
  assert.equal(invalid.status, 400);
});

test('SSE delivers commands and resolves an HTTP wait after ack', async (t) => {
  const { kernel, base } = await startServer(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`${base}/api/stream?client=embed-1`, { signal: controller.signal });
  assert.equal(stream.status, 200);
  const events = serverEvents(stream.body);
  const hello = await events.next('hello');
  assert.equal(hello.clientId, 'embed-1');
  assert.equal(hello.state.visible, false);

  await fetch(`${base}/api/ready`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'embed-1', mode: 'embed', phase: 'hidden', visible: false }),
  });

  const commandResponse = fetch(`${base}/api/command?wait=1&timeout=2000`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'enter', force: true }),
  });
  const command = await events.next('command');
  assert.equal(command.type, 'enter');
  assert.equal(command.force, true);
  assert.equal(command.instance, kernel.instanceId);

  const ack = await fetch(`${base}/api/ack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'embed-1', id: command.id, ok: true, phase: 'idle', visible: true }),
  });
  assert.equal(ack.status, 200);
  const resolved = await (await commandResponse).json();
  assert.equal(resolved.status, 'completed');
  assert.equal(kernel.state().visible, true);

  const report = await fetch(`${base}/api/report`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client: 'embed-1', phase: 'idle', visible: true }),
  });
  assert.equal(report.status, 200);
  await events.cancel();
  controller.abort();
});

test('enter accepts force and invalid audio is rejected', async () => {
  const kernel = new AvatarKernel({ config: CONFIG });
  await kernel.command({ type: 'enter', force: true });
  assert.equal(kernel.queue[0].command.force, true);
  assert.equal(kernel.queue[0].type, 'enter');
  await assert.rejects(
    () => kernel.command({ type: 'speak', text: 'x', audio: Buffer.from('not a wave').toString('base64') }),
    (error) => error.status === 400,
  );
});

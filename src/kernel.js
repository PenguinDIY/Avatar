import { randomUUID } from 'node:crypto';

/** How long a command may wait for a display client before it is dropped. */
const COMMAND_TTL_MS = {
  enter: 0, // persistent: the next client that becomes ready performs the enter animation
  speak: 30_000,
  leave: 60_000,
  action: 10_000,
  stop: 5_000,
  ping: 5_000,
};

const COMMAND_TYPES = new Set(Object.keys(COMMAND_TTL_MS));
const MAX_ACTIONS = 8;
const MAX_TEXT_LENGTH = 4000;
const INFLIGHT_GRACE_MS = 5 * 60_000;

function cleanActions(value) {
  if (!Array.isArray(value)) return [];
  const result = [];
  for (const item of value.slice(0, MAX_ACTIONS)) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '').toLowerCase();
    const name = String(item.name || '').trim();
    if (!name || (type !== 'expression' && type !== 'motion')) continue;
    if (name.length > 120) continue;
    result.push({ type, name });
  }
  return result;
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return text.length > MAX_TEXT_LENGTH ? text.slice(0, MAX_TEXT_LENGTH) : text;
}

function decodeWav(base64) {
  const bad = (message) => Object.assign(new Error(message), { status: 400 });
  if (typeof base64 !== 'string' || !base64) {
    throw bad('audio must be a base64 WAV string');
  }
  let payload = base64;
  const comma = payload.indexOf(',');
  if (payload.startsWith('data:') && comma !== -1) payload = payload.slice(comma + 1);
  let buffer;
  try {
    buffer = Buffer.from(payload, 'base64');
  } catch {
    throw bad('audio is not valid base64');
  }
  if (buffer.length < 44 || buffer.subarray(0, 4).toString('ascii') !== 'RIFF' || buffer.subarray(8, 12).toString('ascii') !== 'WAVE') {
    throw bad('audio must be a RIFF/WAVE file');
  }
  return buffer;
}

/**
 * Stateful command broker for the browser avatar.
 *
 * The kernel owns the display state, queues commands until a renderer is ready,
 * and resolves command acks for HTTP callers. It never plays audio itself: it
 * hands commands to a connected browser renderer over SSE.
 */
export class AvatarKernel {
  constructor({ config = {}, name = 'Avatar', version = '0.1.0' } = {}) {
    this.config = config;
    this.name = name;
    this.version = version;
    this.clients = new Map();
    this.queue = [];
    this.inflight = new Map();
    this.waiters = new Map();
    this.audios = new Map();
    this._nextCommandId = 1;
    this._nextSequence = 1;
    this._nextAudioId = 1;
    this.primaryClientId = null;
    this.desktopClientId = null;
    this.presentation = { phase: 'hidden', visible: false };
    this.instanceId = randomUUID();
    this.startedAt = Date.now();
    this._timer = setInterval(() => this._sweep(), 5000);
    this._timer.unref?.();
  }

  /** Public capability description consumed by orchestration modules (e.g. SoulMate/Animus). */
  capabilities() {
    return {
      model: {
        name: this.config.name || 'Avatar',
        title: this.config.title || '',
        url: this.config.model?.url || '',
      },
      actions: (this.config.actions || []).map((action) => ({
        name: String(action.name || ''),
        type: String(action.type || ''),
        description: String(action.description || ''),
      })),
      defaultExpression: String(this.config.defaultExpression || ''),
      speechBubble: this.config.speech?.bubble !== false,
    };
  }

  _readyClients() {
    return [...this.clients.values()].filter((client) => client.ready && (
      this.desktopClientId ? client.id === this.desktopClientId : client.mode !== 'desktop'
    ));
  }

  displayStatus() {
    return {
      display_mode: this.desktopClientId ? 'desktop' : 'web',
      desktop_ready: Boolean(this.clients.get(this.desktopClientId)?.ready),
      web_ready: [...this.clients.values()].filter(c => c.ready && c.mode !== 'desktop').length,
    };
  }

  // The desktop host registers as a standby renderer. Only promote it after
  // model load; a failed launch must not interrupt the existing browser.
  selectDisplay(desktopId) {
    this.desktopClientId = desktopId;
    const primary = this._choosePrimary();
    this.presentation = { phase: primary?.phase || 'hidden', visible: primary?.visible || false };
    const status = this.displayStatus();
    for (const client of this.clients.values()) this._write(client, 'display', status);
    this._dispatch();
  }

  // Reused renderers are already loaded. Park them without playing a leave
  // animation or queuing an enter before the controller has audio ready.
  parkDisplay() {
    if (this.inflight.size || this.queue.length) return false;
    this.presentation = { phase: 'hidden', visible: false };
    for (const client of this._readyClients()) {
      client.phase = 'hidden';
      client.visible = false;
      this._write(client, 'standby', {});
    }
    return true;
  }

  _publicState() {
    const ready = this._readyClients();
    return {
      phase: this.presentation.phase,
      visible: this.presentation.visible,
      ...this.displayStatus(),
      clients: this.clients.size,
      ready_clients: ready.length,
      primary_client: this.primaryClientId,
      queued: this.queue.length,
      inflight: this.inflight.size,
      model: this.config.name || '',
    };
  }

  health() {
    const ready = this._readyClients().length;
    return {
      ok: true,
      name: this.name,
      version: this.version,
      model: this.config.name || '',
      ...this.displayStatus(),
      clients: this.clients.size,
      ready_clients: ready,
      phase: this.presentation.phase,
      visible: this.presentation.visible,
      uptime_sec: Math.round((Date.now() - this.startedAt) / 1000),
    };
  }

  state() {
    return {
      ...this._publicState(),
      capabilities: this.capabilities(),
      commands: this.queue.map((record) => ({ id: record.id, type: record.type, expires_at: record.expiresAt })),
    };
  }

  _write(client, event, data) {
    if (!client.res || client.res.writableEnded || client.res.destroyed) return false;
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** Register an SSE client; returns a close callback. */
  connect(id, res) {
    const clientId = String(id || '').slice(0, 120) || randomUUID();
    const previous = this.clients.get(clientId);
    if (previous && previous.res !== res) {
      try {
        previous.res.end();
      } catch {
        /* ignore */
      }
    }
    const client = {
      id: clientId,
      res,
      ready: false,
      mode: 'embed',
      connectedAt: Date.now(),
      lastSeenAt: Date.now(),
      phase: 'hidden',
      visible: false,
    };
    this.clients.set(clientId, client);
    this._write(client, 'hello', { clientId, instance: this.instanceId, state: this._publicState() });
    return { clientId, disconnect: () => this._disconnect(clientId, res) };
  }

  /** Browser renderer reports that its Live2D model is loaded and it can take commands. */
  ready(id, payload = {}) {
    const client = this.clients.get(id);
    if (!client) return false;
    client.ready = true;
    client.lastSeenAt = Date.now();
    if (['desktop', 'embed', 'standalone'].includes(payload.mode)) client.mode = payload.mode;
    if (typeof payload.phase === 'string') client.phase = payload.phase;
    if (typeof payload.visible === 'boolean') client.visible = payload.visible;
    this._choosePrimary();
    this._applyClientState(client, payload);
    this._dispatch();
    this._write(client, 'state', this._publicState());
    return true;
  }

  /** Browser renderer reports a phase/visibility transition while idle or busy. */
  report(id, payload = {}) {
    const client = this.clients.get(id);
    if (!client) return false;
    client.lastSeenAt = Date.now();
    if (typeof payload.phase === 'string') client.phase = payload.phase;
    if (typeof payload.visible === 'boolean') client.visible = payload.visible;
    this._applyClientState(client, payload);
    return true;
  }

  _applyClientState(client, payload) {
    if (client.id !== this.primaryClientId) return;
    if (typeof payload.phase === 'string') this.presentation.phase = payload.phase;
    if (typeof payload.visible === 'boolean') this.presentation.visible = payload.visible;
  }

  /** Browser acknowledges a command after it finished (or failed). */
  acknowledge(id, message = {}) {
    const commandId = Number(message.id);
    if (!Number.isFinite(commandId)) return false;
    const record = this.inflight.get(commandId);
    if (!record || record.clientId !== id) return false;
    this.inflight.delete(commandId);
    this._cleanupAudio(record);
    this._recordStateFromAck(record, message);
    const ok = message.ok !== false;
    this._resolveWaiter(commandId, ok ? 'completed' : 'failed', ok ? undefined : String(message.error || 'command failed'));
    return true;
  }

  _recordStateFromAck(record, message) {
    const client = this.clients.get(record.clientId);
    if (!client) return;
    if (typeof message.phase === 'string') client.phase = message.phase;
    if (typeof message.visible === 'boolean') client.visible = message.visible;
    if (record.type === 'enter' && message.ok !== false) {
      client.visible = true;
      client.phase = message.phase || 'idle';
    } else if (record.type === 'leave' && message.ok !== false) {
      client.visible = false;
      client.phase = message.phase || 'hidden';
    } else if (record.type === 'speak' && message.ok !== false) {
      client.phase = message.phase || 'idle';
    } else if (record.type === 'stop' && message.ok !== false) {
      client.phase = message.phase || (client.visible ? 'idle' : 'hidden');
    }
    this._applyClientState(client, client);
  }

  _choosePrimary() {
    const ready = this._readyClients();
    if (!ready.length) {
      this.primaryClientId = null;
      return null;
    }
    const current = this.primaryClientId ? this.clients.get(this.primaryClientId) : null;
    if (ready.includes(current)) {
      const hasEmbed = ready.some((client) => client.mode === 'embed');
      if (current.mode === 'embed' || !hasEmbed) return current;
    }
    const embedded = ready.filter((client) => client.mode === 'embed');
    const pool = embedded.length ? embedded : ready;
    const selected = pool[pool.length - 1];
    this.primaryClientId = selected.id;
    return selected;
  }

  _dispatch() {
    const primary = this._choosePrimary();
    if (!primary) return;
    const now = Date.now();
    const remaining = [];
    for (const record of this.queue) {
      if (record.expiresAt && record.expiresAt <= now) {
        this._removeCommand(record, 'expired');
        continue;
      }
      if (!primary.ready) {
        remaining.push(record);
        continue;
      }
      record.clientId = primary.id;
      record.deliveredAt = now;
      record.attempts = (record.attempts || 0) + 1;
      this.inflight.set(record.id, record);
      if (!this._write(primary, 'command', { ...record.command, id: record.id, seq: record.seq, instance: this.instanceId })) {
        this.inflight.delete(record.id);
        remaining.push(record);
      }
    }
    remaining.sort((left, right) => left.seq - right.seq);
    this.queue = remaining;
  }

  _removeCommand(record, status, error) {
    this._cleanupAudio(record);
    this._resolveWaiter(record.id, status, error);
  }

  _resolveWaiter(id, status, error) {
    const waiter = this.waiters.get(id);
    if (!waiter) return;
    this.waiters.delete(id);
    clearTimeout(waiter.timer);
    waiter.resolve({
      ok: status === 'completed',
      id,
      status,
      ...(error ? { error } : {}),
    });
  }

  _cleanupAudio(record) {
    if (!record || !Array.isArray(record.audioIds)) return;
    for (const audioId of record.audioIds) this.audios.delete(audioId);
    record.audioIds = [];
  }

  _disconnect(id, res) {
    const client = this.clients.get(id);
    if (!client || client.res !== res) return;
    this.clients.delete(id);
    client.ready = false;
    const now = Date.now();
    for (const [commandId, record] of [...this.inflight]) {
      if (record.clientId !== id) continue;
      this.inflight.delete(commandId);
      if ((record.attempts || 0) >= 3 || (record.expiresAt && record.expiresAt <= now)) {
        this._removeCommand(record, 'failed', 'display client disconnected');
      } else {
        record.clientId = null;
        record.deliveredAt = null;
        this.queue.push(record);
      }
    }
    this.queue.sort((left, right) => left.seq - right.seq);
    this._choosePrimary();
    this._dispatch();
  }

  _sweep() {
    const now = Date.now();
    const remaining = [];
    for (const record of this.queue) {
      if (record.expiresAt && record.expiresAt <= now) {
        this._removeCommand(record, 'expired');
      } else {
        remaining.push(record);
      }
    }
    this.queue = remaining;

    for (const [commandId, record] of [...this.inflight]) {
      if (record.deliveredAt && now - record.deliveredAt > INFLIGHT_GRACE_MS) {
        this.inflight.delete(commandId);
        this._removeCommand(record, 'failed', 'command timed out in the browser');
      }
    }

    // Audio buffers that are no longer referenced by any pending command expire.
    const referenced = new Set();
    for (const record of [...this.queue, ...this.inflight.values()]) {
      for (const audioId of record.audioIds || []) referenced.add(audioId);
    }
    for (const [audioId, entry] of [...this.audios]) {
      if (!referenced.has(audioId) && now - entry.createdAt > 60_000) this.audios.delete(audioId);
    }
  }

  /**
   * Queue a command for the browser renderer.
   *
   * `wait` means the returned promise resolves after the browser acks the
   * command, or after `timeoutMs` elapses. Commands remain queued (subject to
   * their TTL) even if the HTTP wait times out, so an `enter` issued before the
   * user opens the panel still plays when the first renderer becomes ready.
   */
  async command(payload, { wait = false, timeoutMs = 30_000 } = {}) {
    if (!payload || typeof payload !== 'object') {
      throw Object.assign(new Error('command body must be an object'), { status: 400 });
    }
    const type = String(payload.type || '').trim().toLowerCase();
    if (!COMMAND_TYPES.has(type)) {
      throw Object.assign(new Error(`unknown avatar command: ${type || '(empty)'}`), { status: 400 });
    }
    const command = { type };
    const audioIds = [];

    if (type === 'speak' || type === 'leave') {
      const text = cleanText(payload.text);
      if (text) command.text = text;
      const actions = cleanActions(payload.actions);
      if (actions.length) command.actions = actions;
      command.muted = payload.muted === true;
      if (payload.audio) {
        const buffer = decodeWav(payload.audio);
        const audioId = `a${this._nextAudioId++}`;
        this.audios.set(audioId, { buffer, createdAt: Date.now() });
        audioIds.push(audioId);
        command.audioUrl = `/api/audio/${audioId}.wav`;
      }
      if (type === 'speak' && !command.audioUrl && !command.text) {
        throw Object.assign(new Error('speak requires text or audio'), { status: 400 });
      }
    } else if (type === 'enter') {
      command.muted = true;
      command.force = payload.force === true;
    } else if (type === 'action') {
      const name = String(payload.name || '').trim();
      if (!name) throw Object.assign(new Error('action requires a name'), { status: 400 });
      command.name = name.slice(0, 120);
      if (payload.actions) command.actions = cleanActions(payload.actions);
    } else if (type === 'stop') {
      command.reason = String(payload.reason || '').slice(0, 200);
    }

    const id = this._nextCommandId++;
    const seq = this._nextSequence++;
    const explicitTtl = Number(payload.ttl_ms);
    const ttlMs = Number.isFinite(explicitTtl) ? Math.max(0, explicitTtl) : COMMAND_TTL_MS[type];
    const record = {
      id,
      seq,
      type,
      command,
      audioIds,
      attempts: 0,
      clientId: null,
      deliveredAt: null,
      createdAt: Date.now(),
      expiresAt: ttlMs > 0 ? Date.now() + ttlMs : null,
    };
    this.queue.push(record);
    this.queue.sort((left, right) => left.seq - right.seq);
    if (type === 'enter' && command.force) {
      // A forced enter means "replay the arrival for this session". New or
      // refreshed renderers should start hidden and wait for the animation;
      // otherwise a stale visible state from an earlier SoulMate run would
      // skip the peek-in animation.
      this.presentation.phase = 'hidden';
      this.presentation.visible = false;
    }

    if (!wait) {
      this._dispatch();
      return Promise.resolve({
        ok: true,
        id,
        status: record.deliveredAt ? 'dispatched' : 'queued',
      });
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        resolve({ ok: false, id, status: 'timeout' });
      }, Math.max(1, Number(timeoutMs) || 30_000));
      timer.unref?.();
      this.waiters.set(id, { resolve, timer });
      this._dispatch();
    });
  }
}

export function createAudioKernelHandler(kernel) {
  return (request, response, audioId) => {
    const entry = kernel.audios.get(audioId);
    if (!entry) {
      response.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: 'audio not found' }));
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Content-Length': entry.buffer.length,
      'Cache-Control': 'no-store',
    });
    response.end(entry.buffer);
  };
}

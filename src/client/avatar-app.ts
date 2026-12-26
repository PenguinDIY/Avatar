import { AvatarLive2D } from './live2d/avatar-live2d';
import type { AckResult, AvatarCommand, AvatarConfig, AvatarDom } from './types';

type Phase = 'hidden' | 'peeking' | 'entering' | 'idle' | 'speaking' | 'leaving';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Read the duration (ms) of a PCM WAV without creating an AudioContext. */
function wavDurationMs(buffer: ArrayBuffer): number {
  try {
    const view = new DataView(buffer);
    if (view.byteLength < 44) return 1500;
    let offset = 12;
    let byteRate = 0;
    while (offset + 8 <= view.byteLength) {
      const id = String.fromCharCode(
        view.getUint8(offset),
        view.getUint8(offset + 1),
        view.getUint8(offset + 2),
        view.getUint8(offset + 3),
      );
      const size = view.getUint32(offset + 4, true);
      const body = offset + 8;
      if (id === 'fmt ' && body + 12 <= view.byteLength) {
        byteRate = view.getUint32(body + 8, true);
      } else if (id === 'data') {
        if (byteRate > 0) return Math.max(1, (size / byteRate) * 1000);
        break;
      }
      offset = body + size + (size % 2);
    }
  } catch {
    /* fall through to the default */
  }
  return 1500;
}

function newClientId(): string {
  try {
    const existing = window.sessionStorage.getItem('avatar.clientId');
    if (existing) return existing;
    const generated = typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    window.sessionStorage.setItem('avatar.clientId', generated);
    return generated;
  } catch {
    return `client-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

/**
 * Browser side of the Avatar kernel. One instance owns the rendered Live2D
 * model, consumes commands over SSE, and acknowledges them after animation,
 * speech and lip-sync complete.
 */
export class AvatarApp {
  private readonly config: AvatarConfig;
  private readonly embed: boolean;
  private readonly dom: AvatarDom;
  private renderer: AvatarLive2D | null = null;
  private clientId = '';
  private source: EventSource | null = null;
  private connected = false;
  private modelReady = false;
  private readyAck = false;
  private visible = false;
  private phase: Phase = 'hidden';
  private queue: AvatarCommand[] = [];
  private processing = false;
  private completed = new Map<number, AckResult>();
  private inProgress = new Set<number>();
  private audio: HTMLAudioElement | null = null;
  private waveTimer: number | null = null;
  private bubbleTimer: number | null = null;
  private readyRetryTimer: number | null = null;
  private lastReport = '';
  private instanceId = '';
  private disposed = false;

  private readonly desktopId: string | null;

  constructor(dom: AvatarDom, config: AvatarConfig, options: { embed: boolean; desktopId: string | null }) {
    this.desktopId = options.desktopId;
    this.dom = dom;
    this.config = config;
    this.embed = options.embed;
    this.dom.stage.style.visibility = 'hidden';
    this.dom.stage.style.transform = 'translateX(110%)';
    this.dom.bubble.classList.remove('is-visible');
  }

  public async init(): Promise<void> {
    this._bindDebugControls();
    this._syncDebugStatus();
    this.renderer = new AvatarLive2D(this.dom.canvas, {
      zoom: this.config.model.zoom,
      onStatus: (message) => console.log(`[avatar] ${message}`),
    });
    await this.renderer.load(this.config.model.url);
    if (this.config.defaultExpression) this.renderer.setExpression(this.config.defaultExpression);
    this.modelReady = true;
    const url = new URL(window.location.href);
    if (url.searchParams.get('standby') === '1') {
      // Load and acknowledge readiness offstage. A later enter owns the reveal.
      this._applyHiddenInstant();
      if (!this.desktopId) {
        url.searchParams.delete('standby');
        history.replaceState(history.state, '', url);
      }
    } else if (!this.embed) {
      this._applyVisibleInstant();
    }
    this._connect();
    this._syncDebugStatus();
  }

  private _connect(): void {
    this.clientId = this.desktopId || newClientId();
    const source = new EventSource(`/api/stream?client=${encodeURIComponent(this.clientId)}`);
    this.source = source;

    source.addEventListener('hello', (event) => {
      this._handleHello(event as MessageEvent);
    });
    source.addEventListener('display', (event) => {
      this._handleHello(event as MessageEvent);
    });
    source.addEventListener('state', (event) => {
      this._handleHello(event as MessageEvent);
    });
    source.addEventListener('standby', () => {
      if (this.processing || this.queue.length) return;
      this._applyHiddenInstant();
      this._report();
      this._syncDebugStatus();
    });
    source.addEventListener('command', (event) => {
      this._handleCommand(event as MessageEvent);
    });
    source.onopen = () => {
      this.connected = true;
      this.readyAck = false;
      this._syncDebugStatus();
      void this._postReady();
    };
    source.onerror = () => {
      this.connected = false;
      this.readyAck = false;
      this.lastReport = '';
      this._syncDebugStatus();
    };
    window.addEventListener('beforeunload', () => this.dispose());
  }

  private _handleHello(event: MessageEvent): void {
    let payload: any;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    const incomingInstance = String(payload.instance || '');
    if (incomingInstance && incomingInstance !== this.instanceId) {
      this.instanceId = incomingInstance;
      this.completed.clear();
      this.inProgress.clear();
    }
    const state = payload.state || {};
    if (!this.desktopId) {
      const paused = (state.display_mode || payload.display_mode) === 'desktop';
      document.body.classList.toggle('desktop-active', paused);
      this.renderer?.setPaused(paused);
    }
    // On first connect the kernel may have persisted a visible state (e.g. the
    // panel was refreshed after the avatar entered). Do not replay the peek
    // animation in that case: snap to the last known presentation.
    if (this.embed && !this.processing && this.queue.length === 0 && !this.inProgress.size) {
      if (typeof state.visible === 'boolean') {
        this._snapVisibility(state.visible);
      }
      if (state.visible && typeof state.phase === 'string' && state.phase !== 'hidden') {
        this.phase = state.phase as Phase;
      }
    }
    this._syncDebugStatus();
  }

  private _handleCommand(event: MessageEvent): void {
    let command: AvatarCommand;
    try {
      command = JSON.parse(event.data) as AvatarCommand;
    } catch {
      return;
    }
    if (!command || typeof command !== 'object') return;
    const incomingInstance = String((command as any).instance || '');
    if (incomingInstance && incomingInstance !== this.instanceId) {
      this.instanceId = incomingInstance;
      this.completed.clear();
      this.inProgress.clear();
    }
    const id = Number(command.id);
    if (!Number.isFinite(id)) return;
    command.id = id;
    const done = this.completed.get(id);
    if (done) {
      void this._postAck(id, done);
      return;
    }
    if (this.inProgress.has(id)) return;
    this.queue.push(command);
    void this._pump();
  }

  private async _pump(): Promise<void> {
    if (this.processing || this.disposed) return;
    const command = this.queue.shift();
    if (!command) return;
    this.processing = true;
    this.inProgress.add(command.id);
    let result: AckResult;
    try {
      result = await this._execute(command);
    } catch (error) {
      result = { ok: false, error: errorText(error), phase: this.phase, visible: this.visible };
      // Never leave the renderer stuck in a transient phase after an error.
      this._removeWave();
      this._hideBubbleSoon(0);
      this.dom.stage.style.clipPath = 'none';
      try {
        this.renderer?.stopLipSync();
      } catch {
        /* ignore */
      }
      if (!this.visible) {
        this.dom.stage.style.visibility = 'hidden';
        this.dom.stage.style.transform = 'translateX(110%)';
      }
      this._setPhase(this.visible ? 'idle' : 'hidden');
    }
    this.inProgress.delete(command.id);
    this.completed.set(command.id, result);
    if (this.completed.size > 200) {
      const oldest = this.completed.keys().next().value;
      if (oldest !== undefined) this.completed.delete(oldest);
    }
    await this._postAck(command.id, result);
    this.processing = false;
    if (this.queue.length) void this._pump();
    this._syncDebugStatus();
  }

  private async _execute(command: AvatarCommand): Promise<AckResult> {
    switch (command.type) {
      case 'ping':
        return { ok: true, phase: this.phase, visible: this.visible };
      case 'enter':
        await this._enter(command.force === true);
        return { ok: true, phase: this.phase, visible: this.visible };
      case 'speak':
        return this._speak(command);
      case 'leave':
        return this._leave(command);
      case 'action':
        await this._action(String(command.name || ''));
        return { ok: true, phase: this.phase, visible: this.visible };
      case 'stop':
        this._stopSpeech();
        return { ok: true, phase: this.phase, visible: this.visible };
      default:
        throw new Error(`Unsupported avatar command: ${command.type}`);
    }
  }

  private async _enter(force = false): Promise<void> {
    if (!force && this.visible) {
      this._setPhase('idle', true);
      return;
    }
    if (force && this.visible) {
      // Start the replay from off-screen; the command explicitly asks for the
      // peek-in animation even though a previous renderer left the stage shown.
      this._removeWave();
      this._hideBubbleSoon(0);
      this.dom.stage.style.transform = 'translateX(110%)';
      this.dom.stage.style.visibility = 'hidden';
      this.dom.stage.style.clipPath = 'none';
      this.visible = false;
      this.phase = 'hidden';
    }
    const enter = this.config.enter || {};
    const peekMs = Math.max(0, Number(enter.peekMs ?? 700));
    const enterMs = Math.max(0, Number(enter.enterMs ?? 950));
    const peekShift = Math.min(0.95, Math.max(0.2, Number(enter.peekShift ?? 0.5)));
    const clipBottom = Math.min(90, Math.max(0, Number(enter.peekClipBottom ?? 0)));
    const peekTransform = `translateX(${(peekShift * 100).toFixed(2)}%)`;

    this._setPhase('peeking', false);
    this.dom.stage.style.clipPath = clipBottom > 0 ? `inset(0 0 ${clipBottom}% 0)` : 'none';
    await this._animateTransform('translateX(110%)', peekTransform, peekMs, 'ease-out');
    this._setPhase('entering', false);
    await this._animateEntry(peekTransform, 'translateX(0%)', clipBottom, enterMs);
    this.dom.stage.style.clipPath = 'none';
    this.visible = true;
    this._setPhase('idle', true);
  }

  private async _speak(command: AvatarCommand): Promise<AckResult> {
    const text = String(command.text || '');
    const actions = Array.isArray(command.actions) ? command.actions : [];
    this._showBubble(text);
    this._applyActions(actions, { holdWave: false });
    this._setPhase('speaking');
    let warning = '';
    try {
      if (command.audioUrl) {
        const played = await this._playSpeechAudio(command.audioUrl, command.muted === true);
        if (played.warning) warning = played.warning;
      } else if (text) {
        // No audio supplied: keep the visual speaking beat so actions and the
        // bubble remain visible to API-only clients.
        await sleep(Math.min(8000, Math.max(1400, text.length * 120)));
      } else if (actions.length) {
        await sleep(1200);
      }
      return {
        ok: true,
        phase: this.phase,
        visible: this.visible,
        ...(warning ? { warning } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        error: errorText(error),
        phase: this.phase,
        visible: this.visible,
      };
    } finally {
      this.renderer?.stopLipSync();
      this._resetExpression();
      this._setPhase(this.visible ? 'idle' : 'hidden');
      this._hideBubbleSoon(700);
    }
  }

  private async _leave(command: AvatarCommand): Promise<AckResult> {
    const leave = this.config.leave || {};
    const slideMs = Math.max(0, Number(leave.slideMs ?? 950));
    const actions = Array.isArray(command.actions) ? [...command.actions] : [];
    if (leave.action && !actions.some((action) => action && action.name === leave.action)) {
      actions.push({ type: 'motion', name: leave.action });
    }
    // A leave should still show the farewell if a previous enter never ran
    // (for example after an API-driven leave on a fresh page).
    if (!this.visible) this._applyVisibleInstant();

    this._showBubble(String(command.text || ''));
    this._applyActions(actions, { holdWave: true });
    this._setPhase('speaking');
    let warning = '';
    try {
      if (command.audioUrl) {
        const played = await this._playSpeechAudio(command.audioUrl, command.muted === true);
        if (played.warning) warning = played.warning;
      } else {
        await sleep(actions.length ? 1500 : 800);
      }
    } catch (error) {
      warning = `goodbye audio failed: ${errorText(error)}`;
    }

    this.renderer?.stopLipSync();
    this._resetExpression();
    this._removeWave();
    this.dom.stage.style.clipPath = 'none';
    this._hideBubbleSoon(0);
    this._setPhase('leaving', true);
    if (slideMs > 0) {
      await this._animateTransform('translateX(0%)', 'translateX(110%)', slideMs, 'cubic-bezier(0.4, 0, 0.9, 0.5)');
    } else {
      this.dom.stage.style.transform = 'translateX(110%)';
    }
    this.dom.stage.style.visibility = 'hidden';
    this.visible = false;
    this._setPhase('hidden', false);
    return {
      ok: true,
      phase: 'hidden',
      visible: false,
      ...(warning ? { warning } : {}),
    };
  }

  private async _action(name: string): Promise<void> {
    if (!name) throw new Error('action requires a name');
    const entry = this._findAction(name);
    if (!entry) throw new Error(`unknown avatar action: ${name}`);
    this._runAction(entry, { holdWave: false });
  }

  private _findAction(name: string) {
    return (this.config.actions || []).find((action) => action.name === name);
  }

  private _applyActions(actions: { type?: string; name?: string }[], options: { holdWave: boolean }): void {
    this._removeWave();
    for (const item of actions) {
      if (!item || !item.name) continue;
      const entry = this._findAction(String(item.name));
      if (!entry) continue;
      this._runAction(entry, options);
    }
  }

  private _runAction(entry: { name: string; type?: string; target?: string; index?: number; waveCss?: boolean }, options: { holdWave: boolean }): void {
    if (entry.type === 'expression') {
      this.renderer?.setExpression(String(entry.target || ''));
    } else if (entry.type === 'motion') {
      this.renderer?.startMotion(String(entry.target || ''), Number(entry.index) || 0);
    }
    if (entry.waveCss) this._wave(options.holdWave);
  }

  private _wave(hold: boolean): void {
    const body = this.dom.avatarBody;
    if (this.waveTimer) {
      clearTimeout(this.waveTimer);
      this.waveTimer = null;
    }
    body.classList.remove('is-waving');
    // Restart the CSS animation even when a previous wave action is still active.
    void body.offsetWidth;
    body.classList.add('is-waving');
    if (!hold) {
      this.waveTimer = window.setTimeout(() => {
        this.waveTimer = null;
        body.classList.remove('is-waving');
      }, 1600);
    }
  }

  private _removeWave(): void {
    if (this.waveTimer) {
      clearTimeout(this.waveTimer);
      this.waveTimer = null;
    }
    this.dom.avatarBody.classList.remove('is-waving');
  }

  private _resetExpression(): void {
    if (this.config.defaultExpression) this.renderer?.setExpression(this.config.defaultExpression);
  }

  private async _playSpeechAudio(url: string, muted: boolean): Promise<{ warning?: string }> {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`audio request failed (${response.status})`);
    const blob = await response.blob();
    if (!blob.size) throw new Error('audio response was empty');
    const objectUrl = URL.createObjectURL(blob);

    if (muted) {
      // When SoulMate plays the synthesized voice on the host speaker, the
      // browser only lip-syncs. Avoiding an <audio> element here also avoids
      // the browser autoplay policy for muted audio and matches the duration
      // of the externally played clip.
      const durationMs = wavDurationMs(await blob.arrayBuffer());
      this.renderer?.startLipSync(objectUrl);
      try {
        await sleep(durationMs);
        return {};
      } finally {
        this.renderer?.stopLipSync();
        URL.revokeObjectURL(objectUrl);
      }
    }

    const audio = new Audio(objectUrl);
    audio.preload = 'auto';
    audio.muted = false;
    this.audio = audio;
    this.renderer?.startLipSync(objectUrl);

    const completion = new Promise<void>((resolve, reject) => {
      audio.addEventListener('ended', () => resolve(), { once: true });
      audio.addEventListener('error', () => reject(new Error('audio playback failed')), { once: true });
    });
    completion.catch(() => {});

    let warning: string | undefined;
    try {
      try {
        await audio.play();
      } catch (error) {
        // Unmuted playback can be blocked by the browser autoplay policy. Keep
        // the visual lip-sync alive with muted playback and report the fallback.
        audio.muted = true;
        await audio.play();
        warning = 'autoplay blocked; played muted';
      }
      await completion;
      return warning ? { warning } : {};
    } finally {
      if (this.audio === audio) this.audio = null;
      this.renderer?.stopLipSync();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      URL.revokeObjectURL(objectUrl);
    }
  }

  private _showBubble(text: string): void {
    if (this.bubbleTimer) {
      clearTimeout(this.bubbleTimer);
      this.bubbleTimer = null;
    }
    if (!text || this.config.speech?.bubble === false) {
      this.dom.bubble.classList.remove('is-visible');
      return;
    }
    this.dom.bubbleText.textContent = text;
    this.dom.bubble.classList.add('is-visible');
  }

  private _hideBubbleSoon(delayMs: number): void {
    if (this.bubbleTimer) {
      clearTimeout(this.bubbleTimer);
      this.bubbleTimer = null;
    }
    if (delayMs <= 0) {
      this.dom.bubble.classList.remove('is-visible');
      return;
    }
    this.bubbleTimer = window.setTimeout(() => {
      this.bubbleTimer = null;
      this.dom.bubble.classList.remove('is-visible');
    }, delayMs);
  }

  private _stopSpeech(): void {
    if (this.audio) {
      try {
        this.audio.pause();
        this.audio.removeAttribute('src');
      } catch {
        /* ignore */
      }
      this.audio = null;
    }
    this.renderer?.stopLipSync();
    this._resetExpression();
    this._removeWave();
    this._hideBubbleSoon(0);
    this._setPhase(this.visible ? 'idle' : 'hidden');
  }

  private _applyHiddenInstant(): void {
    this.dom.stage.style.visibility = 'hidden';
    this.dom.stage.style.transform = 'translateX(110%)';
    this.dom.stage.style.clipPath = 'none';
    this._removeWave();
    this._hideBubbleSoon(0);
    this.visible = false;
    this.phase = 'hidden';
  }

  private _applyVisibleInstant(): void {
    this.dom.stage.style.visibility = 'visible';
    this.dom.stage.style.transform = 'translateX(0%)';
    this.dom.stage.style.clipPath = 'none';
    this.visible = true;
    this.phase = 'idle';
    this._report();
  }

  private _snapVisibility(visible: boolean): void {
    if (visible) {
      this.dom.stage.style.visibility = 'visible';
      this.dom.stage.style.transform = 'translateX(0%)';
      this.dom.stage.style.clipPath = 'none';
      this.visible = true;
      if (this.phase === 'hidden') this.phase = 'idle';
    } else {
      this.dom.stage.style.visibility = 'hidden';
      this.dom.stage.style.transform = 'translateX(110%)';
      this.dom.stage.style.clipPath = 'none';
      this.visible = false;
      this.phase = 'hidden';
    }
  }

  private async _animateEntry(peekTransform: string, endTransform: string, clipBottom: number, durationMs: number): Promise<void> {
    const stage = this.dom.stage;
    stage.style.visibility = 'visible';
    if (clipBottom <= 0) {
      await this._animateTransform(peekTransform, endTransform, durationMs, 'cubic-bezier(0.22, 0.7, 0.2, 1)');
      return;
    }
    const fromClip = `inset(0 0 ${clipBottom}% 0)`;
    const toClip = 'inset(0 0 0% 0)';
    if (durationMs <= 0 || typeof stage.animate !== 'function') {
      stage.style.transform = endTransform;
      stage.style.clipPath = 'none';
      if (durationMs > 0) await sleep(durationMs);
      return;
    }
    stage.style.clipPath = fromClip;
    const animation = stage.animate(
      [
        { transform: peekTransform, clipPath: fromClip },
        { transform: endTransform, clipPath: toClip },
      ],
      { duration: durationMs, easing: 'cubic-bezier(0.22, 0.7, 0.2, 1)', fill: 'forwards' },
    );
    try {
      await animation.finished;
    } catch {
      /* animation canceled by a page discard */
    }
    stage.style.transform = endTransform;
    stage.style.clipPath = 'none';
    animation.cancel();
  }

  private async _animateTransform(from: string, to: string, durationMs: number, easing: string): Promise<void> {
    const stage = this.dom.stage;
    stage.style.visibility = 'visible';
    stage.style.transform = from;
    if (durationMs <= 0) {
      stage.style.transform = to;
      return;
    }
    if (typeof stage.animate !== 'function') {
      stage.style.transform = to;
      await sleep(durationMs);
      return;
    }
    const animation = stage.animate(
      [{ transform: from }, { transform: to }],
      { duration: durationMs, easing, fill: 'forwards' },
    );
    try {
      await animation.finished;
    } catch {
      /* animation canceled by a page discard */
    }
    stage.style.transform = to;
    animation.cancel();
  }

  private _setPhase(phase: Phase, visible = this.visible): void {
    this.phase = phase;
    this.visible = visible;
    this._report();
    this._syncDebugStatus();
  }

  private _report(): void {
    if (!this.connected || !this.clientId || !this.modelReady) return;
    const next = `${this.phase}:${this.visible}`;
    if (next === this.lastReport) return;
    this.lastReport = next;
    void fetch('/api/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client: this.clientId,
        phase: this.phase,
        visible: this.visible,
      }),
    }).catch(() => {});
  }

  private async _postReady(): Promise<void> {
    if (!this.connected || !this.modelReady || this.readyAck) return;
    try {
      const response = await fetch('/api/ready', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client: this.clientId,
          mode: this.desktopId ? 'desktop' : this.embed ? 'embed' : 'standalone',
          phase: this.phase,
          visible: this.visible,
        }),
      });
      if (response.ok) {
        this.readyAck = true;
        window.avatarDesktop?.loaded();
        if (this.readyRetryTimer) {
          clearTimeout(this.readyRetryTimer);
          this.readyRetryTimer = null;
        }
        return;
      }
    } catch {
      /* retry below */
    }
    if (this.readyRetryTimer) clearTimeout(this.readyRetryTimer);
    this.readyRetryTimer = window.setTimeout(() => {
      this.readyRetryTimer = null;
      void this._postReady();
    }, 1500);
  }

  private async _postAck(id: number, result: AckResult): Promise<void> {
    const payload = {
      client: this.clientId,
      id,
      ok: result.ok !== false,
      error: result.error || '',
      warning: result.warning || '',
      phase: this.phase,
      visible: this.visible,
    };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetch('/api/ack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (response.ok) return;
      } catch {
        /* retry */
      }
      if (attempt < 2) await sleep(250 * (attempt + 1));
    }
  }

  private _bindDebugControls(): void {
    if (this.embed) return;
    const buttons = Array.from(this.dom.debugPanel.querySelectorAll<HTMLButtonElement>('[data-debug-action]'));
    for (const button of buttons) {
      button.addEventListener('click', () => {
        const kind = button.dataset.debugAction || '';
        const command: Record<string, unknown> = kind === 'leave'
          ? { type: 'leave', text: this.config.name ? `${this.config.name} 向你告别。` : '再见。' }
          : kind === 'wave'
            ? { type: 'action', name: 'wave' }
            : kind === 'enter'
              ? { type: 'enter', force: true }
              : { type: kind };
        void fetch('/api/command', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(command),
        }).catch(() => this._status('无法连接 Avatar 内核'));
      });
    }
  }

  private _syncDebugStatus(): void {
    if (this.embed) return;
    const state = `model=${this.modelReady ? 'ready' : 'loading'} · sse=${this.connected ? 'connected' : 'offline'} · phase=${this.phase} · visible=${this.visible}`;
    this.dom.debugStatus.textContent = state;
  }

  private _status(message: string): void {
    if (this.embed) {
      console.log(`[avatar] ${message}`);
      return;
    }
    this.dom.debugStatus.textContent = message;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.source?.close();
    this.source = null;
    if (this.readyRetryTimer) clearTimeout(this.readyRetryTimer);
    if (this.bubbleTimer) clearTimeout(this.bubbleTimer);
    if (this.waveTimer) clearTimeout(this.waveTimer);
    this._stopSpeech();
    this.renderer?.dispose();
    this.renderer = null;
  }
}

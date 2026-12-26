import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

function launchDesktop(address, id, standby) {
  // Requiring electron can synchronously download a missing binary. Never do
  // that on an HTTP request: installation is an explicit, separate step.
  const pkg = path.join(ROOT, 'node_modules', 'electron');
  const marker = path.join(pkg, 'path.txt');
  const exe = fs.existsSync(marker) && path.join(pkg, 'dist', fs.readFileSync(marker, 'utf8').trim());
  if (!exe || !fs.existsSync(exe)) {
    throw new Error('桌面运行时未安装，请在 Avatar 目录执行 pnpm install 和 pnpm desktop:install');
  }
  const host = address.family === 'IPv6' ? '[::1]' : '127.0.0.1';
  const url = `http://${host}:${address.port}/?desktop=${id}${standby ? '&standby=1' : ''}`;
  const env = { ...process.env, AVATAR_DESKTOP_URL: url };
  delete env.ELECTRON_RUN_AS_NODE;
  return spawn(exe, [path.join(ROOT, 'desktop', 'main.cjs')], {
    env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
  });
}

function conflict(message) {
  return Object.assign(new Error(message), { status: 409 });
}

export class DesktopController {
  constructor(kernel, launch = launchDesktop) {
    this.kernel = kernel;
    this.launch = launch;
    this.child = null;
    this.pending = null;
  }

  async select(mode, address, standby = false) {
    if (this.pending) {
      if (mode === 'desktop') return this.pending;
      throw conflict('桌面形象正在启动，请稍后再切换');
    }
    const { kernel } = this;
    if (mode === 'desktop' && kernel.displayStatus().desktop_ready) return;
    if (mode === 'web' && !this.child) return;
    if (kernel.inflight.size) throw conflict('形象正在执行指令，请稍后再切换');
    if (mode === 'web') {
      this.stop();
      return;
    }
    if (this.child) this.stop();
    const id = randomUUID();
    const child = this.launch(address, id, standby);
    this.child = child;
    child.once('exit', () => {
      if (child !== this.child) return;
      this.child = null;
      if (kernel.desktopClientId === id) kernel.selectDisplay(null);
    });
    // Electron sends ready only after the model has joined this kernel via SSE.
    this.pending = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('桌面模型加载超时，请检查 WebGL 和模型文件')), 15_000);
      const fail = (error) => { clearTimeout(timer); reject(error); };
      child.once('error', fail);
      child.once('exit', () => fail(new Error('桌面进程已退出，请检查 Avatar 日志')));
      child.once('message', (message) => {
        clearTimeout(timer);
        const client = kernel.clients.get(id);
        if (message !== 'ready' || !client?.ready || client.mode !== 'desktop' || child !== this.child || !child.connected) {
          return reject(new Error(message?.error || '桌面显示端未就绪'));
        }
        if (kernel.inflight.size) return reject(conflict('形象正在执行指令，请稍后再切换'));
        kernel.selectDisplay(id);
        child.send('show');
        resolve();
      });
    });
    try {
      await this.pending;
    } catch (error) {
      this.stop();
      throw error;
    } finally {
      this.pending = null;
    }
  }

  stop() {
    const child = this.child;
    this.child = null;
    if (this.kernel.desktopClientId) this.kernel.selectDisplay(null);
    if (child?.connected) child.disconnect();
    if (child) setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
    }, 1500).unref();
  }
}

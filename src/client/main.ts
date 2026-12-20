import './stage.css';
import { AvatarApp } from './avatar-app';
import type { AvatarConfig, AvatarDom } from './types';

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing DOM element #${id}`);
  return found as T;
}

async function boot(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const embed = params.get('embed') === '1';
  document.body.classList.remove('mode-embed', 'mode-standalone');
  document.body.classList.add(embed ? 'mode-embed' : 'mode-standalone');

  const dom: AvatarDom = {
    stage: element('stage'),
    avatarBody: element('avatar-body'),
    canvas: element<HTMLCanvasElement>('avatar-canvas'),
    bubble: element('speech-bubble'),
    bubbleText: element('speech-bubble-text'),
    debugPanel: element('debug-panel'),
    debugStatus: element('debug-status'),
  };

  try {
    const response = await fetch('/api/config', { cache: 'no-store' });
    if (!response.ok) throw new Error(`avatar config request failed (${response.status})`);
    const config = (await response.json()) as AvatarConfig;
    const app = new AvatarApp(dom, config, { embed });
    (window as any).avatarApp = app;
    await app.init();
  } catch (error) {
    console.error('[avatar] boot failed:', error);
    dom.debugStatus.textContent = `启动失败：${error instanceof Error ? error.message : String(error)}`;
  }
}

void boot();

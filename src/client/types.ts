export interface AvatarActionConfig {
  name: string;
  type: 'expression' | 'motion' | string;
  target: string;
  index?: number;
  waveCss?: boolean;
  description?: string;
}

export interface AvatarConfig {
  name: string;
  title?: string;
  version?: string;
  model: { url: string; zoom?: number };
  defaultExpression?: string;
  idleMotionGroup?: string;
  actions: AvatarActionConfig[];
  enter?: { peekMs?: number; enterMs?: number; peekShift?: number; peekClipBottom?: number };
  leave?: { action?: string; slideMs?: number };
  speech?: { bubble?: boolean };
}

export interface CommandAction {
  type: string;
  name: string;
}

export interface AvatarCommand {
  id: number;
  seq?: number;
  type: 'enter' | 'speak' | 'leave' | 'action' | 'stop' | 'ping' | string;
  text?: string;
  audioUrl?: string;
  muted?: boolean;
  actions?: CommandAction[];
  name?: string;
  [key: string]: unknown;
}

export interface AckResult {
  ok: boolean;
  error?: string;
  warning?: string;
  phase?: string;
  visible?: boolean;
}

export interface AvatarDom {
  stage: HTMLElement;
  avatarBody: HTMLElement;
  canvas: HTMLCanvasElement;
  bubble: HTMLElement;
  bubbleText: HTMLElement;
  debugPanel: HTMLElement;
  debugStatus: HTMLElement;
}

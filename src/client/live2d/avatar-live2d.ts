import { CubismFramework, Option } from '@framework/live2dcubismframework';
import { CubismMatrix44 } from '@framework/math/cubismmatrix44';
import { CubismWebGLOffscreenManager } from '@framework/rendering/cubismoffscreenmanager';

import * as LAppDefine from './lappdefine';
import { LAppModel } from './lappmodel';
import { LAppPal } from './lapppal';
import { LAppSubdelegate } from './lappsubdelegate';

export interface AvatarLive2DOptions {
  zoom?: number;
  onStatus?: (message: string) => void;
}

function splitModelUrl(modelUrl: string): { baseDir: string; fileName: string } {
  const url = new URL(modelUrl, window.location.origin);
  const slash = url.pathname.lastIndexOf('/');
  return {
    baseDir: url.pathname.slice(0, slash + 1),
    fileName: url.pathname.slice(slash + 1),
  };
}

/**
 * Minimal Live2D renderer for the Avatar browser kernel.
 *
 * Based on the official Cubism SDK for Web sample, but decoupled from the
 * sample's UI and model carousel. Rendering uses a transparent WebGL canvas.
 */
export class AvatarLive2D {
  private readonly _canvas: HTMLCanvasElement;
  private readonly _subdelegate = new LAppSubdelegate();
  private _model: LAppModel | null = null;
  private _started = false;
  private _disposed = false;
  private _zoom = 1;
  private _ready = false;
  private readonly _onStatus: (message: string) => void;

  constructor(canvas: HTMLCanvasElement, options: AvatarLive2DOptions = {}) {
    this._canvas = canvas;
    this._zoom = Number(options.zoom) > 0 ? Number(options.zoom) : 1;
    this._onStatus = options.onStatus || ((message: string) => console.log(`[avatar:live2d] ${message}`));
  }

  public isReady(): boolean {
    return this._ready;
  }

  public async load(modelUrl: string): Promise<void> {
    if (this._started) throw new Error('Live2D renderer is already started');
    this._started = true;
    if (!this._subdelegate.initialize(this._canvas)) {
      throw new Error('WebGL2 is not available in this browser');
    }

    const option = new Option();
    option.logFunction = LAppPal.printMessage;
    option.loggingLevel = LAppDefine.CubismLoggingLevel;
    CubismFramework.startUp(option);
    CubismFramework.initialize();

    const { baseDir, fileName } = splitModelUrl(modelUrl);
    const model = new LAppModel();
    model.setSubdelegate(this._subdelegate);
    this._model = model;
    model.loadAssets(baseDir, fileName);

    this._run();
    const deadline = Date.now() + 30_000;
    while (!this._disposed && !model.isReady()) {
      if (Date.now() > deadline) throw new Error('Timed out while loading the Live2D model');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (this._disposed) throw new Error('Live2D renderer was disposed while loading');
    this._ready = true;
    this._onStatus(`model loaded: ${fileName}`);
  }

  public getModel(): LAppModel | null {
    return this._model;
  }

  public setExpression(name: string): boolean {
    const model = this._model;
    if (!model || !this._ready || !name) return false;
    model.setExpression(name);
    return true;
  }

  public startMotion(group: string, index = 0, priority = LAppDefine.PriorityNormal): boolean {
    const model = this._model;
    if (!model || !this._ready || !group) return false;
    model.startMotion(group, Math.max(0, Number(index) || 0), priority);
    return true;
  }

  public startLipSync(audioUrl: string): boolean {
    const model = this._model;
    if (!model || !this._ready) return false;
    model.startLipSync(audioUrl);
    return true;
  }

  public stopLipSync(): void {
    this._model?.stopLipSync();
  }

  private _paused = false;

  public setPaused(paused: boolean): void {
    this._paused = paused;
  }

  private _run(): void {
    const loop = (): void => {
      if (this._disposed) return;
      LAppPal.updateTime();
      if (!this._paused) this._render();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  private _render(): void {
    const gl = this._subdelegate.getGl();
    if (!gl || gl.isContextLost()) return;
    this._subdelegate.update();

    gl.clearColor(0.0, 0.0, 0.0, 0.0);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.clearDepth(1.0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const model = this._model;
    if (!model || !model.isReady()) return;

    CubismWebGLOffscreenManager.getInstance().beginFrameProcess(gl);
    const { width, height } = this._subdelegate.getCanvas();
    const projection = new CubismMatrix44();
    const cubismModel = model.getModel();
    if (cubismModel) {
      if (cubismModel.getCanvasWidth() > 1.0 && width < height) {
        model.getModelMatrix().setWidth(2.0);
        projection.scale(1.0, width / height);
      } else {
        projection.scale(height / width, 1.0);
      }
      if (this._zoom !== 1) projection.scale(this._zoom, this._zoom);
    }
    model.update();
    model.draw(projection);
    CubismWebGLOffscreenManager.getInstance().endFrameProcess(gl);
    CubismWebGLOffscreenManager.getInstance().releaseStaleRenderTextures(gl);
  }

  public dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._ready = false;
    this._model?.release();
    this._model = null;
    this._subdelegate.release();
    CubismFramework.dispose();
  }
}

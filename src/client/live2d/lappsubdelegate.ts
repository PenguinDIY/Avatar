/**
 * A small, view-less Canvas sub-delegate for the Avatar kernel.
 *
 * Adapted from CubismWebSamples' LAppSubdelegate. The original sample also
 * draws a background and gear icon through LAppView; the Avatar is an overlay
 * with a transparent background, so only the WebGL context, texture manager
 * and resize handling are kept here.
 */

import { LAppGlManager } from './lappglmanager';
import { LAppTextureManager } from './lapptexturemanager';

export class LAppSubdelegate {
  private _canvas: HTMLCanvasElement | null = null;
  private _glManager = new LAppGlManager();
  private _textureManager = new LAppTextureManager();
  private _frameBuffer: WebGLFramebuffer | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _needResize = false;

  public initialize(canvas: HTMLCanvasElement): boolean {
    if (!this._glManager.initialize(canvas)) return false;
    this._canvas = canvas;
    this.resize();
    this._textureManager.setGlManager(this._glManager);
    const gl = this._glManager.getGl();
    this._frameBuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this._resizeObserver = new ResizeObserver(() => {
      this._needResize = true;
    });
    this._resizeObserver.observe(canvas);
    return true;
  }

  public resize(): void {
    if (!this._canvas) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.round(this._canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(this._canvas.clientHeight * ratio));
    if (this._canvas.width !== width || this._canvas.height !== height) {
      this._canvas.width = width;
      this._canvas.height = height;
    }
    const gl = this._glManager.getGl();
    if (gl) gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
  }

  /** Apply a pending resize once per animation frame. */
  public update(): void {
    if (!this._needResize) return;
    this._needResize = false;
    this.resize();
  }

  public release(): void {
    this._resizeObserver?.disconnect();
    this._resizeObserver = null;
    this._textureManager.release();
    this._glManager.release();
  }

  public getTextureManager(): LAppTextureManager {
    return this._textureManager;
  }

  public getFrameBuffer(): WebGLFramebuffer | null {
    return this._frameBuffer;
  }

  public getCanvas(): HTMLCanvasElement {
    return this._canvas;
  }

  public getGlManager(): LAppGlManager {
    return this._glManager;
  }

  public getGl(): WebGLRenderingContext | WebGL2RenderingContext {
    return this._glManager.getGl();
  }
}

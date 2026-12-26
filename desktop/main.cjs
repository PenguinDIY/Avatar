const { app, BrowserWindow, ipcMain, Menu, nativeImage, screen, Tray } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const url = new URL(process.env.AVATAR_DESKTOP_URL);
const id = url.searchParams.get('desktop');
if (!process.send || !['127.0.0.1', '[::1]'].includes(url.hostname) || !id) {
  throw new Error('Start the desktop via the local Avatar kernel');
}
app.setPath('userData', path.join(app.getPath('appData'), 'SoulMate-Avatar', url.port));
const settings = path.join(app.getPath('userData'), 'position.json');
let win, tray;
let movable = false;

// Closing the parent IPC channel also covers an unexpected Node process exit.
process.on('disconnect', () => app.quit());
app.on('window-all-closed', () => app.quit());

function initialBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  const height = Math.min(660, area.height);
  const width = Math.min(Math.round(height * 0.68), area.width);
  return { width, height, x: area.x + area.width - width, y: area.y + area.height - height };
}

function savedBounds() {
  const bounds = initialBounds();
  try {
    const { x, y } = JSON.parse(fs.readFileSync(settings, 'utf8'));
    if (Number.isInteger(x) && Number.isInteger(y)) {
      const { workArea: a } = screen.getDisplayMatching({ ...bounds, x, y });
      if (x >= a.x && y >= a.y && x + bounds.width <= a.x + a.width && y + bounds.height <= a.y + a.height) {
        return { ...bounds, x, y };
      }
    }
  } catch { /* first launch or no longer readable */ }
  return bounds;
}

function rememberPosition() {
  try { fs.writeFileSync(settings, JSON.stringify(win.getBounds())); }
  catch (error) { console.warn('[avatar] cannot save position:', error.message); }
}

function createTray() {
  // A compact two-tone circular A, independent of the user's Live2D model.
  const pixels = Buffer.alloc(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const dx = Math.abs(x - 15.5);
    if (dx ** 2 + (y - 15.5) ** 2 > 240) continue;
    const a = y >= 6 && y <= 24 && (Math.abs(dx - (y - 5) * 0.37) < 2 || (y >= 17 && y <= 19 && dx < 5));
    pixels.writeUInt32LE(a ? 0xffffffff : 0xff5257c8, (y * 32 + x) * 4);
  }
  tray = new Tray(nativeImage.createFromBitmap(pixels, { width: 32, height: 32 }));
  tray.setToolTip('Avatar · 右键调整位置或退出桌面模式');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '允许拖动（取消勾选恢复鼠标穿透）', type: 'checkbox', click(item) {
      movable = item.checked;
      win.setIgnoreMouseEvents(!movable);
    } },
    { label: '移回右下角', click() { win.setBounds(initialBounds()); rememberPosition(); } },
    { type: 'separator' },
    { label: '退出桌面模式', click: () => app.quit() },
  ]));
}

app.whenReady().then(async () => {
  win = new BrowserWindow({
    ...savedBounds(), title: 'Avatar', show: false, transparent: true, frame: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, resizable: false,
    focusable: false, backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required',
    },
  });
  win.setIgnoreMouseEvents(true);
  win.on('moved', rememberPosition);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('render-process-gone', () => app.quit());
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ipcMain.once('avatar:loaded', (event, error) => {
    if (event.sender !== win.webContents || event.senderFrame?.url !== url.href) return;
    if (process.connected) process.send(error ? { error } : 'ready');
  });
  process.once('message', message => {
    if (message !== 'show') return;
    win.showInactive();
    createTray();
  });
  await win.loadURL(url.href);
}).catch(error => {
  console.error('[avatar] desktop failed:', error);
  app.exit(1);
});

import { app, BrowserWindow, dialog, session } from 'electron';
import { join } from 'node:path';
import { isSiteUrl, webOrigin } from './links';

const origin = webOrigin(app.isPackaged
  ? require('../package.json').huahuoWebOrigin
  : process.env.HUAHUO_WEB_ORIGIN ?? 'http://127.0.0.1:4175', app.isPackaged);
const entryUrl = new URL(app.isPackaged ? '/' : process.env.HUAHUO_WEB_PATH ?? '/', origin).href;
if (!isSiteUrl(entryUrl, origin)) throw new Error('网页入口须在配置的 Web 站点内');

async function openWeb() {
  const icon = join(__dirname, '../assets/icon.png');
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(icon);
  session.defaultSession.setPermissionRequestHandler((_web, _permission, respond) => respond(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.on('will-download', event => event.preventDefault());

  const win = new BrowserWindow({
    width: 1180, height: 804, minWidth: 680, minHeight: 500,
    title: '花火', icon, autoHideMenuBar: true,
    webPreferences: {sandbox: true, nodeIntegration: false, contextIsolation: true},
  });
  win.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  const stayOnSite = (event: Electron.Event<{url: string}>) => {
    if (!isSiteUrl(event.url, origin)) event.preventDefault();
  };
  win.webContents.on('will-navigate', stayOnSite);
  win.webContents.on('will-redirect', stayOnSite);
  app.on('second-instance', () => {
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  while (!win.isDestroyed()) {
    try {
      await win.loadURL(entryUrl);
      return;
    } catch {
      if (win.isDestroyed()) return;
      const { response } = await dialog.showMessageBox(win, {
        message: '无法加载花火网页，请检查网络或 Web 服务。', buttons: ['重试', '关闭'], cancelId: 1,
      });
      if (response !== 0) {
        if (!win.isDestroyed()) win.close();
        return;
      }
    }
  }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(openWeb);
}

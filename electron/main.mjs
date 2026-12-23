import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isMock = process.argv.includes('--mock') || process.env.MR_MOCK === '1';

let mainWindow = null;
let internalServer = null;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

async function startInternalServer() {
  const { server } = createApp({ mock: isMock });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  internalServer = server;
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 1040,
    minHeight: 680,
    title: isMock ? 'MeetingRoom · 独立多 AI 研讨室（演示模式）' : 'MeetingRoom · 独立多 AI 研讨室',
    icon: path.join(__dirname, '..', 'public', 'icon.png'),
    backgroundColor: '#0f1117',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#131620',
      symbolColor: '#cbd5e1',
      height: 36,
    },
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    if (/^https?:\/\//i.test(targetUrl)) {
      shell.openExternal(targetUrl);
    }
    return { action: 'deny' };
  });

  mainWindow.loadURL(url);
  mainWindow.on('closed', () => { mainWindow = null; });
}

ipcMain.handle('mr:pick-folder', async (_event, defaultPath) => {
  const opts = {
    title: '选择目标工作区目录',
    properties: ['openDirectory'],
  };
  if (defaultPath && typeof defaultPath === 'string') opts.defaultPath = defaultPath;
  const res = await dialog.showOpenDialog(mainWindow, opts);
  if (res.canceled || !res.filePaths?.length) return '';
  return res.filePaths[0];
});

ipcMain.handle('mr:reveal-in-folder', async (_event, filePath) => {
  if (filePath && typeof filePath === 'string') {
    shell.showItemInFolder(filePath);
    return true;
  }
  return false;
});

app.whenReady().then(async () => {
  try {
    const url = await startInternalServer();
    createWindow(url);
  } catch (err) {
    dialog.showErrorBox('MeetingRoom 启动失败', err?.message || String(err));
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (internalServer) {
    try { internalServer.close(); } catch { /* ignore */ }
    internalServer = null;
  }
  app.quit();
});

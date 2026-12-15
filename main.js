const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');

// Enable audio and speech autoplay without requiring user gesture restrictions
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let mainWindow = null;
let activeOllamaRequest = null;

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    mainWindow.webContents.send(channel, payload);
  }
}

function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// User data persistence directory
const userDataDir = path.join(app.getPath('userData'), 'ChristPortalData');
if (!fs.existsSync(userDataDir)) {
  fs.mkdirSync(userDataDir, { recursive: true });
}

const storeFilePath = path.join(userDataDir, 'portal_store.json');

function loadStore() {
  try {
    if (fs.existsSync(storeFilePath)) {
      const data = fs.readFileSync(storeFilePath, 'utf-8');
      const store = JSON.parse(data);
      if (!store || typeof store !== 'object' || Array.isArray(store)) throw new Error('Invalid store');
      return store;
    }
  } catch (err) {
    console.error('Error reading store:', err);
    throw new Error('Could not read the saved journal. The original file has been preserved.');
  }
  return {};
}

function saveStore(data) {
  try {
    const next = storeFilePath + '.tmp';
    fs.writeFileSync(next, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(next, storeFilePath);
    return true;
  } catch (err) {
    console.error('Error saving store:', err);
    return false;
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 920,
    minWidth: 1080,
    minHeight: 720,
    frame: false, // Custom sacred frameless titlebar
    backgroundColor: '#07090e',
    show: false,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('maximize', () => {
    sendToRenderer('window:maximized-change', true);
  });

  mainWindow.on('unmaximize', () => {
    sendToRenderer('window:maximized-change', false);
  });

  // Open external links in user's default browser (http/https only)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(url);
      }
    } catch (_) {}
    return { action: 'deny' };
  });

  // Keep the app window on the app: a clicked link in a reply would otherwise replace it with
  // a remote page that still gets the preload bridge. Open http(s) links in the browser instead.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(url);
      }
    } catch (_) {}
  });
}

// Window controls IPC
ipcMain.handle('window:minimize', () => {
  if (mainWindow) mainWindow.minimize();
});

ipcMain.handle('window:maximize', () => {
  if (mainWindow) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  }
});

ipcMain.handle('window:close', () => {
  if (mainWindow) mainWindow.close();
});

ipcMain.handle('window:is-maximized', () => {
  return mainWindow ? mainWindow.isMaximized() : false;
});

// Storage IPC
ipcMain.handle('storage:get', (event, key) => {
  const store = loadStore();
  return key ? store[key] : store;
});

ipcMain.handle('storage:set', (event, key, val) => {
  const store = loadStore();
  store[key] = val;
  return saveStore(store);
});

ipcMain.handle('storage:delete', (event, key) => {
  const store = loadStore();
  delete store[key];
  return saveStore(store);
});

// Ollama API Integration
ipcMain.handle('ollama:list-models', async (event, hostUrl = 'http://127.0.0.1:11434') => {
  try {
    const url = new URL('/api/tags', hostUrl);
    const response = await fetch(url.toString(), { method: 'GET' });
    if (!response.ok) {
      throw new Error(`HTTP Error: ${response.status}`);
    }
    const data = await response.json();
    return { success: true, models: data.models || [] };
  } catch (err) {
    return { success: false, error: err.message, models: [] };
  }
});

// Ollama Chat Streaming via IPC
ipcMain.handle('ollama:chat-stream', async (event, { hostUrl = 'http://127.0.0.1:11434', model, messages, options = {} }) => {
  return new Promise((resolve) => {
    let settled = false;
    let doneSent = false;

    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };

    const emitDone = (payload) => {
      if (!doneSent) {
        doneSent = true;
        sendToRenderer('ollama:done', payload);
      }
    };

    try {
      if (activeOllamaRequest) {
        activeOllamaRequest._aborted = true;
        try { activeOllamaRequest.destroy(); } catch (_) {}
        activeOllamaRequest = null;
      }

      const targetUrl = new URL('/api/chat', hostUrl);
      if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
        throw new Error(`Unsupported Ollama URL protocol: ${targetUrl.protocol}`);
      }

      const isHttps = targetUrl.protocol === 'https:';
      const transport = isHttps ? https : http;
      const postData = JSON.stringify({
        model: model,
        messages: messages,
        stream: true,
        options: options
      });

      const reqOptions = {
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        path: targetUrl.pathname + targetUrl.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData)
        }
      };

      const req = transport.request(reqOptions, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          if (activeOllamaRequest === req) {
            activeOllamaRequest = null;
          }
          const errMsg = `Ollama returned HTTP status ${res.statusCode}`;
          if (!req._aborted) {
            sendToRenderer('ollama:error', { error: errMsg });
          }
          finish({ success: false, error: errMsg });
          return;
        }

        let buffer = '';
        const processLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed.message && parsed.message.content) {
              sendToRenderer('ollama:chunk', {
                content: parsed.message.content,
                done: parsed.done || false
              });
            }
            if (parsed.done) {
              emitDone({
                total_duration: parsed.total_duration,
                eval_count: parsed.eval_count,
                eval_duration: parsed.eval_duration
              });
              finish({ success: true, completed: true });
            }
          } catch (e) {
            // Ignore line parse error on partial chunks
          }
        };

        res.on('data', (chunk) => {
          if (req._aborted) return;
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop(); // keep last incomplete chunk

          for (const line of lines) {
            processLine(line);
          }
        });

        res.on('end', () => {
          if (activeOllamaRequest === req) {
            activeOllamaRequest = null;
          }
          if (!req._aborted) {
            if (buffer && buffer.trim()) {
              processLine(buffer);
              buffer = '';
            }
            emitDone({ done: true });
          }
          finish({ success: !req._aborted, aborted: !!req._aborted });
        });

        res.on('error', (err) => {
          if (activeOllamaRequest === req) {
            activeOllamaRequest = null;
          }
          if (!req._aborted) {
            sendToRenderer('ollama:error', { error: err.message });
          }
          finish({ success: false, aborted: !!req._aborted, error: err.message });
        });
      });

      req._aborted = false;

      req.on('error', (err) => {
        if (activeOllamaRequest === req) {
          activeOllamaRequest = null;
        }
        if (!req._aborted) {
          sendToRenderer('ollama:error', { error: err.message });
        }
        finish({ success: false, aborted: !!req._aborted, error: err.message });
      });

      activeOllamaRequest = req;
      req.write(postData);
      req.end();
    } catch (error) {
      activeOllamaRequest = null;
      sendToRenderer('ollama:error', { error: error.message });
      finish({ success: false, error: error.message });
    }
  });
});

ipcMain.handle('ollama:abort', () => {
  if (activeOllamaRequest) {
    activeOllamaRequest._aborted = true;
    try {
      activeOllamaRequest.destroy();
    } catch (e) {}
    activeOllamaRequest = null;
    return { success: true };
  }
  return { success: false, message: 'No active generation' };
});

// Native Export Dialog for Conversations or Prayers
ipcMain.handle('dialog:export-markdown', async (event, { defaultFilename = 'Lord_Prayer_Dialogue.md', content }) => {
  if (!mainWindow) return { success: false };
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Sacred Conversation',
    defaultPath: defaultFilename,
    filters: [
      { name: 'Markdown Document', extensions: ['md'] },
      { name: 'Text Document', extensions: ['txt'] }
    ]
  });

  if (canceled || !filePath) {
    return { success: false, canceled: true };
  }

  try {
    fs.writeFileSync(filePath, content, 'utf-8');
    return { success: true, filePath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Natural Neural Spoken Word Voice (MsEdgeTTS)
ipcMain.handle('tts:synthesize', async (event, { text, voice = 'en-US-RogerNeural', rate = '-8%', pitch = '-4Hz' }) => {
  let tts = null;
  try {
    const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');
    tts = new MsEdgeTTS();
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const safeText = escapeXml(text || '');
    const { audioStream } = tts.toStream(safeText, {
      rate: rate || '-8%',
      pitch: pitch || '-4Hz'
    });

    const chunks = [];
    return await new Promise((resolve) => {
      audioStream.on('data', chunk => chunks.push(chunk));
      audioStream.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const base64 = buffer.toString('base64');
        resolve({ success: true, audioData: `data:audio/mp3;base64,${base64}` });
      });
      audioStream.on('error', (err) => {
        resolve({ success: false, error: err.message });
      });
    });
  } catch (err) {
    return { success: false, error: err.message };
  } finally {
    if (tts && typeof tts.close === 'function') {
      try { tts.close(); } catch (_) {}
    }
  }
});

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

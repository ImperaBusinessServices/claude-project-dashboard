const { app, BrowserWindow, ipcMain, dialog, shell, Tray, Menu, nativeImage, screen, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { exec, spawn, execFile, execFileSync } = require('child_process');

// Platform helpers. The app started life Windows-only; these gate the
// Windows-specific shell-outs (Windows Terminal, PowerShell, cmd) so the macOS
// build takes a native path at each site instead.
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

const APP_VERSION = require('./package.json').version;
const GITHUB_OWNER = 'ImperaBusinessServices';
const GITHUB_REPO = 'claude-project-dashboard';
const RELEASES_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases?per_page=30`;

const HOME = process.env.USERPROFILE || process.env.HOME || require('os').homedir();
const SETTINGS_PATH = path.join(HOME, '.claude-manager-settings.json');
const GLOBAL_CLAUDE_MD = path.join(HOME, '.claude', 'CLAUDE.md');
const CLAUDE_SETTINGS_PATH = path.join(HOME, '.claude', 'settings.json');

// Folders to skip when scanning
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__', '.venv', 'venv', '.cache', 'build', 'coverage']);

const MEMORY_PROTOCOL_BEGIN = '<!-- BEGIN: claude-manager memory protocol v1 -->';
const MEMORY_PROTOCOL_END = '<!-- END: claude-manager memory protocol v1 -->';
// `self` is how the file addresses its reader: "Claude" in the global CLAUDE.md,
// "You" in a project's AGENTS.md (the cross-tool file Codex/OpenCode read instead).
function memoryProtocolBlock(self = 'Claude') {
  return `${MEMORY_PROTOCOL_BEGIN}

## Project memory protocol

Each project may contain a \`brain/\` folder for persistent context across sessions:
- \`STATE.md\` — what's in flight right now. Start it with a **\`## Objective\`** section: one or two plain, punchy sentences on what this project is for. Keep it that short — NOT a list of links (URLs go in \`links.md\`).
- \`next.md\` — the checklist of what's next. Mark each item \`- [ ]\` not started, \`- [~]\` in progress, \`- [?]\` done & awaiting the user's OK, \`- [x]\` approved & closed. **${self} must mark finished work \`[?]\`, never \`[x]\`** — only the user gives final approval by closing it. **Whenever you write a to-do list or a series of tasks, ALWAYS use this 4-state checklist format** (not plain bullets) — the status report turns it into a click-to-cycle tracker the user approves stage by stage, and their clicks sync back here while the dashboard is open. Keep it current.
- \`changelog.md\` — append-only log: YYYY-MM-DD — what changed, with file paths
- \`decisions.md\` — decisions with a one-line Why
- \`links.md\` — the project's important/live URLs, one bullet each: \`- [Name](https://url) — short description\`. Shown as tiles in the status report. **Keep it current** when a page/URL is added, moved, or retired.
- \`backlog.md\` — optional. Macro / future ideas not yet actionable — kept OUT of \`next.md\` so "Up next" stays focused on what's genuinely next. Shown as a collapsed "Backlog" card in the status report. One bullet each.

### Triggers
- **"WWW?"** / **"where were we?"** → read \`./brain/STATE.md\`, \`./brain/next.md\`, and the last 20 lines of \`./brain/changelog.md\`. Tell the user where we are and what's next. If no \`brain/\` folder, say "no project memory here yet — want me to start one?" and bootstrap on yes.
- **"save state"** / **"SS!"** → make \`STATE.md\`/\`next.md\`/\`changelog.md\`/\`decisions.md\` current and consistent. Confirm done in one sentence.

### Update protocol (automatic — don't wait to be asked)
- After every meaningful step → update \`./brain/STATE.md\` and append to \`./brain/changelog.md\` (with file paths of what changed).
- On any decision that affects future work → append to \`./brain/decisions.md\` with a one-line **Why:**.
- When a live page/URL is added, moved, or retired → add or update its bullet in \`./brain/links.md\`.
- Before a natural pause → run the "save state" sweep.

### Date convention
Always write dates as \`YYYY-MM-DD\`. Convert relative references ("yesterday", "Thursday") to absolute dates when filing.

${MEMORY_PROTOCOL_END}`;
}
const MEMORY_PROTOCOL_TEMPLATE = memoryProtocolBlock();

function agentsMdStub(projectName) {
  return `# ${projectName}\n\nProject instructions go here.\n`;
}

// Codex, OpenCode and the rest can't read CLAUDE.md — they read AGENTS.md, the
// cross-tool standard. Without one, "WWW?" and "save state" mean nothing to them.
// Creates the file, or appends the marked block to an existing one; never clobbers.
function seedAgentsMd(folderPath, projectName) {
  const agentsMdPath = path.join(folderPath, 'AGENTS.md');
  let content = agentsMdStub(projectName);
  if (fs.existsSync(agentsMdPath)) {
    content = fs.readFileSync(agentsMdPath, 'utf-8');
    if (content.includes(MEMORY_PROTOCOL_BEGIN)) return agentsMdPath;
  }
  const sep = content.endsWith('\n') ? '\n' : '\n\n';
  fs.writeFileSync(agentsMdPath, content + sep + memoryProtocolBlock('You') + '\n');
  return agentsMdPath;
}

let mainWindow;
let settings = loadSettings();

// Tray meter state (the optional Zeno-style live icon + click-popup)
let tray = null;
let flyoutWindow = null;
let latestUsage = null;   // last good usage payload, cached from the renderer
let isQuitting = false;   // true once we're really quitting (not close-to-tray)

// Two-way status-report sync: a tiny loopback HTTP server the browser report
// pings (via sendBeacon) when you click a task, so we can write the new state
// back into that project's brain/next.md. 127.0.0.1 only — never exposed.
let syncServer = null;
let syncPort = null;
// Random per-launch secret. Embedded only into the locally-generated report
// files, and required on every sync request — so a random web page you visit
// can't forge clicks into your next.md files even though the port is loopback.
let syncToken = crypto.randomBytes(16).toString('hex');

// Single-instance lock: if a copy of the app is already running (e.g. hidden in
// the tray with the meter on), don't start a second one — just resurface the
// existing window. Without this, every launch spawned a fresh process and a
// fresh tray icon, so opening/closing repeatedly piled up duplicate meters.
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
}

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      return JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'));
    }
  } catch (e) {}
  // Auto-detect common Claude project locations (skip .claude — it's config, not projects)
  const candidates = [
    path.join(HOME, 'OneDrive', 'claude'),
    path.join(HOME, 'claude-projects'),
    path.join(HOME, 'Documents', 'claude'),
    path.join(HOME, 'Projects')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return { projectRoot: dir };
    }
  }
  return { projectRoot: '' };
}

function saveSettings(s) {
  settings = s;
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(s, null, 2));
}

// Find the newest file modification time inside a directory (recursive, shallow limit)
function newestMtime(dir, depth = 0) {
  if (depth > 4) return 0;
  let newest = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        const sub = newestMtime(full, depth + 1);
        if (sub > newest) newest = sub;
      } else {
        try {
          const mt = fs.statSync(full).mtimeMs;
          if (mt > newest) newest = mt;
        } catch (e) {}
      }
    }
  } catch (e) {}
  return newest;
}

// Get top-level folders only, with subfolder info
function findProjects(dir) {
  const results = [];
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      const stats = fs.statSync(fullPath);
      const hasClaudeMd = fs.existsSync(path.join(fullPath, 'CLAUDE.md'));
      const subprojects = [];
      findSubProjects(fullPath, subprojects, 0);
      const fileModified = newestMtime(fullPath);
      results.push({
        name: entry.name,
        path: fullPath,
        modified: Math.max(stats.mtimeMs, fileModified),
        created: stats.birthtimeMs,
        hasClaudeMd,
        subprojects
      });
    }
  } catch (e) {}
  return results;
}

function findSubProjects(dir, results, depth) {
  if (depth > 3) return;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (fs.existsSync(path.join(fullPath, 'CLAUDE.md'))) {
        results.push(path.relative(path.dirname(dir), fullPath).replace(/\\/g, '/'));
      }
      findSubProjects(fullPath, results, depth + 1);
    }
  } catch (e) {}
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 720,
    minWidth: 700,
    minHeight: 500,
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    autoHideMenuBar: true,
    titleBarStyle: 'default',
    title: 'Terminal Project Dashboard'
  });

  mainWindow.loadFile('index.html');

  // Open target="_blank" / external links in the user's real browser instead
  // of a bare Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // Close-to-tray: when the tray meter is on, the X button hides the window
  // (the app keeps running in the tray, Zeno-style) instead of quitting.
  mainWindow.on('close', (e) => {
    if (!isQuitting && settings.trayEnabled) {
      e.preventDefault();
      mainWindow.hide();
      // macOS: also drop the dock icon so it reads as "minimized to the menu
      // bar" (Zeno-style). showMainWindow restores it.
      if (IS_MAC && app.dock) app.dock.hide();
      if (!settings.trayBalloonShown && tray) {
        const title = 'Still running';
        const body = 'The usage meter is here in your ' + (IS_MAC ? 'menu bar' : 'tray')
          + '. Click it to reopen the dashboard, or right-click to quit.';
        try {
          // displayBalloon is Windows-only; macOS uses a native Notification.
          if (IS_MAC) new Notification({ title, body }).show();
          else tray.displayBalloon({ title, content: body });
        } catch (err) {}
        saveSettings({ ...settings, trayBalloonShown: true });
      }
    }
  });
}

if (gotInstanceLock) {
  app.whenReady().then(() => {
    createWindow();
    if (settings.trayEnabled) createTray();
    startSyncServer();
  });
}
app.on('before-quit', () => { isQuitting = true; });
// Only quit on all-windows-closed when the tray meter isn't keeping us alive.
// On macOS the convention is to stay running after the last window closes
// (the user quits with Cmd-Q), so don't auto-quit there.
app.on('window-all-closed', () => { if (!IS_MAC && !settings.trayEnabled) app.quit(); });
// macOS: clicking the dock icon when no window is showing should reopen it.
app.on('activate', () => { showMainWindow(); });

// ---- Two-way status-report sync server (loopback only) ----
// Flip the marker on one task line in a project's brain/next.md:
// state 0 -> [ ], 1 -> [~], 2 -> [?], 3 -> [x]. Matches the task by its exact
// source text so it survives the file being re-ordered. Only ever touches that
// single file, and only a single character on a matching line.
// A sync request may only target a folder inside the dashboard's project root
// (junction-linked projects live under the root too, so this still covers them).
function isAllowedProjectPath(projectPath) {
  try {
    if (!projectPath || typeof projectPath !== 'string') return false;
    var root = settings.projectRoot;
    if (!root) return false;
    // Case-fold only on Windows (case-insensitive FS). Case-folding on macOS
    // could treat two genuinely different folders differing only in case as the
    // same, so keep exact case there.
    var normRoot = path.resolve(root);
    var normProj = path.resolve(projectPath);
    if (IS_WIN) { normRoot = normRoot.toLowerCase(); normProj = normProj.toLowerCase(); }
    return normProj !== normRoot && normProj.indexOf(normRoot + path.sep) === 0;
  } catch (e) { return false; }
}

function applyTaskStateToNextMd(projectPath, taskText, state) {
  try {
    if (!projectPath || typeof projectPath !== 'string') return false;
    var norm = path.normalize(projectPath);
    if (norm.indexOf('..') !== -1) return false;
    var marker = ({ 0: ' ', 1: '~', 2: '?', 3: 'x' })[state];
    if (marker === undefined) return false;
    var nextPath = path.join(norm, 'brain', 'next.md');
    if (!fs.existsSync(nextPath)) return false;
    var want = String(taskText || '').trim();
    if (!want) return false;
    var lines = fs.readFileSync(nextPath, 'utf-8').split(/\r?\n/);
    var changed = false;
    for (var i = 0; i < lines.length; i++) {
      var m = lines[i].match(/^(\s*[-*]\s+\[)[ xX~/?-](\]\s+)(.*)$/);
      if (m && m[3].trim() === want) {
        lines[i] = m[1] + marker + m[2] + m[3];
        changed = true;
        break;
      }
    }
    if (!changed) return false;
    fs.writeFileSync(nextPath, lines.join('\n'));
    return true;
  } catch (e) { return false; }
}

function startSyncServer() {
  if (syncServer) return;
  var server = http.createServer(function (req, res) {
    // No CORS headers on purpose: the report fires the click and ignores the
    // response, so cross-origin pages gain nothing — and we don't want to invite
    // them to read it. Reject anything that isn't a loopback POST to /task.
    var host = (req.headers.host || '').split(':')[0];
    if (host !== '127.0.0.1' && host !== 'localhost') { res.writeHead(403); res.end(); return; }
    if (req.method !== 'POST' || (req.url || '').split('?')[0] !== '/task') {
      res.writeHead(404); res.end(); return;
    }
    var chunks = [], size = 0;
    req.on('data', function (c) {
      size += c.length;
      if (size > 65536) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () {
      var code = 400;
      try {
        var data = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (data.token !== syncToken) {
          code = 403;  // forged request (a real report carries the launch token)
        } else if (!isAllowedProjectPath(data.project)) {
          code = 403;  // path outside the dashboard's project folder
        } else {
          code = applyTaskStateToNextMd(data.project, data.task, data.state) ? 204 : 400;
        }
        if (process.env.USAGE_DEBUG) console.log('[sync] ' + JSON.stringify(data.task) + ' -> ' + data.state + ' code=' + code);
      } catch (e) {}
      try { res.writeHead(code); res.end(); } catch (e) {}
    });
    req.on('error', function () { try { res.writeHead(400); res.end(); } catch (e) {} });
  });
  var candidates = [47615, 47616, 47617, 47618, 47619];
  var idx = 0;
  server.on('error', function (e) {
    if (e && e.code === 'EADDRINUSE' && idx < candidates.length) {
      server.listen(candidates[idx++], '127.0.0.1');
    } else {
      syncServer = null; syncPort = null;
    }
  });
  server.on('listening', function () {
    syncServer = server;
    syncPort = server.address().port;
    if (process.env.USAGE_DEBUG) console.log('[sync] listening on 127.0.0.1:' + syncPort);
  });
  server.listen(candidates[idx++], '127.0.0.1');
}

// ---- Tray meter (live system-tray usage icon + click-popup flyout) ----

function showMainWindow() {
  if (IS_MAC && app.dock) app.dock.show();
  if (!mainWindow) { createWindow(); return; }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  if (tray) return;
  // Electron's nativeImage can't decode .ico on macOS (it returns an empty
  // image and the menu-bar item would be invisible), so load a PNG there. The
  // live canvas gauge replaces this idle image once usage data arrives.
  const trayImgPath = path.join(__dirname, IS_MAC ? 'tray-icon.png' : 'icon.ico');
  tray = new Tray(nativeImage.createFromPath(trayImgPath));
  tray.setToolTip('Claude usage — waiting…');
  tray.on('click', (event, bounds) => toggleFlyout(bounds));
  tray.on('right-click', () => {
    tray.popUpContextMenu(Menu.buildFromTemplate([
      { label: 'Open Dashboard', click: showMainWindow },
      { type: 'separator' },
      { label: 'Quit', click: () => { isQuitting = true; app.quit(); } }
    ]));
  });
  // Ask the renderer to draw the current gauge right away (if it has data)
  if (mainWindow) mainWindow.webContents.send('tray-render-now');
}

function destroyTray() {
  if (flyoutWindow) { try { flyoutWindow.close(); } catch (e) {} flyoutWindow = null; }
  if (tray) { try { tray.destroy(); } catch (e) {} tray = null; }
}

function createFlyout() {
  flyoutWindow = new BrowserWindow({
    width: 300, height: 230,
    show: false, frame: false, resizable: false, movable: false,
    transparent: true, skipTaskbar: true, alwaysOnTop: true, fullscreenable: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  flyoutWindow.loadFile('tray-flyout.html');
  flyoutWindow.on('blur', () => { if (flyoutWindow && !flyoutWindow.webContents.isDevToolsFocused()) flyoutWindow.hide(); });
}

function toggleFlyout(bounds) {
  if (!flyoutWindow) createFlyout();
  if (flyoutWindow.isVisible()) { flyoutWindow.hide(); return; }
  const w = 300, h = 230;
  const pt = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(pt);
  const wa = display.workArea;
  // Center over the tray icon if we have its bounds, else over the cursor
  let cx = (bounds && bounds.width) ? (bounds.x + bounds.width / 2) : pt.x;
  let x = Math.round(cx - w / 2);
  // Windows tray sits at the bottom; the macOS menu-bar icon sits at the top,
  // so the flyout drops DOWN from the icon there instead of rising from a taskbar.
  let y = IS_MAC
    ? (bounds && bounds.height ? bounds.y + bounds.height : wa.y) + 4
    : wa.y + wa.height - h - 6;
  x = Math.min(Math.max(wa.x + 4, x), wa.x + wa.width - w - 4);
  flyoutWindow.setBounds({ x, y, width: w, height: h });
  flyoutWindow.webContents.send('tray-usage', latestUsage);
  flyoutWindow.show();
  flyoutWindow.focus();
}

// Renderer pushes each fresh usage payload here so the tray + flyout stay in sync
// without adding a second poller (the endpoint rate-limits easily).
ipcMain.on('usage-update', (event, data) => {
  if (data && data.success) latestUsage = data;
  if (flyoutWindow && flyoutWindow.isVisible()) {
    flyoutWindow.webContents.send('tray-usage', latestUsage);
  }
});

ipcMain.on('set-tray-icon', (event, dataUrl, tooltip) => {
  if (process.env.USAGE_DEBUG) console.log('[tray] set-icon dataUrlLen=' + (dataUrl ? dataUrl.length : 0) + ' tip=' + JSON.stringify(tooltip));
  if (!tray) return;
  try {
    if (dataUrl) tray.setImage(nativeImage.createFromDataURL(dataUrl));
    if (tooltip) tray.setToolTip(tooltip);
  } catch (e) {}
});

ipcMain.handle('get-cached-usage', async () => latestUsage);
ipcMain.handle('show-main-window', async () => { showMainWindow(); if (flyoutWindow) flyoutWindow.hide(); });
ipcMain.handle('quit-app', async () => { isQuitting = true; app.quit(); });

ipcMain.handle('get-tray-enabled', async () => !!settings.trayEnabled);
ipcMain.handle('set-tray-enabled', async (event, enabled) => {
  saveSettings({ ...settings, trayEnabled: !!enabled });
  if (enabled) {
    createTray();
  } else {
    destroyTray();
    if (mainWindow && !mainWindow.isVisible()) showMainWindow();
  }
  return !!settings.trayEnabled;
});

// Get settings
ipcMain.handle('get-settings', async () => {
  return settings;
});

// Choose project root folder
ipcMain.handle('choose-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose your Claude projects folder',
    properties: ['openDirectory']
  });
  if (!result.canceled && result.filePaths.length > 0) {
    saveSettings({ ...settings, projectRoot: result.filePaths[0] });
    return settings;
  }
  return settings;
});

// Get all project folders (with archive status + cached summary)
ipcMain.handle('get-folders', async () => {
  if (!settings.projectRoot || !fs.existsSync(settings.projectRoot)) {
    return [];
  }
  const archived = settings.archived || {};
  const favorites = settings.favorites || {};
  const summaries = settings.summaries || {};
  const projects = findProjects(settings.projectRoot);
  return projects.map(p => ({
    ...p,
    archived: !!archived[p.path],
    favorite: !!favorites[p.path],
    summary: summaries[p.path] ? summaries[p.path].text : null,
    summaryManual: summaries[p.path] ? !!summaries[p.path].manual : false,
    hasBrain: hasBrainFolder(p.path),
    hasStatusReport: hasStatusReport(p.path)
  }));
});

// Toggle archive status for a project
ipcMain.handle('toggle-archive', async (event, folderPath) => {
  if (!settings.archived) settings.archived = {};
  if (settings.archived[folderPath]) {
    delete settings.archived[folderPath];
  } else {
    settings.archived[folderPath] = true;
  }
  saveSettings(settings);
  return settings.archived[folderPath] || false;
});

// Toggle favorite status for a project
ipcMain.handle('toggle-favorite', async (event, folderPath) => {
  if (!settings.favorites) settings.favorites = {};
  if (settings.favorites[folderPath]) {
    delete settings.favorites[folderPath];
  } else {
    settings.favorites[folderPath] = true;
  }
  saveSettings(settings);
  return settings.favorites[folderPath] || false;
});

// Shortcut icons in the toolbar (double-click a project's star). `shortcuts` is an
// ordered list of folder paths; the limit is how many icons the toolbar shows.
const DEFAULT_SHORTCUT_LIMIT = 3;
const MAX_SHORTCUT_LIMIT = 10;
function getShortcuts() {
  const n = settings.shortcutLimit;
  return {
    list: Array.isArray(settings.shortcuts) ? settings.shortcuts : [],
    limit: Number.isInteger(n) && n >= 1 && n <= MAX_SHORTCUT_LIMIT ? n : DEFAULT_SHORTCUT_LIMIT
  };
}
ipcMain.handle('get-shortcuts', async () => getShortcuts());
ipcMain.handle('set-shortcuts', async (event, list) => {
  const clean = Array.isArray(list) ? [...new Set(list.filter(p => typeof p === 'string' && p))] : [];
  saveSettings({ ...settings, shortcuts: clean });
  return getShortcuts();
});
ipcMain.handle('set-shortcut-limit', async (event, limit) => {
  saveSettings({ ...settings, shortcutLimit: parseInt(limit, 10) });
  return getShortcuts();
});

// Delete a project folder (send to Recycle Bin). Guarded: only archived projects
// inside the configured projectRoot can be deleted, so an accidental click on an
// active project can't wipe a folder. Uses shell.trashItem so it's recoverable.
ipcMain.handle('delete-folder', async (event, folderPath) => {
  try {
    if (!folderPath || !fs.existsSync(folderPath)) {
      return { success: false, error: 'Folder not found' };
    }
    // Must live inside the project root we scan.
    const root = settings.projectRoot ? path.resolve(settings.projectRoot) : null;
    const target = path.resolve(folderPath);
    if (!root || target === root || !target.startsWith(root + path.sep)) {
      return { success: false, error: 'Folder is outside the projects folder' };
    }
    // Must be archived first (UI only offers Delete on the Archived tab).
    if (!settings.archived || !settings.archived[folderPath]) {
      return { success: false, error: 'Archive the project before deleting it' };
    }
    await shell.trashItem(target);
    // Clean up any settings that referenced this folder.
    if (settings.archived) delete settings.archived[folderPath];
    if (settings.favorites) delete settings.favorites[folderPath];
    if (settings.summaries) delete settings.summaries[folderPath];
    if (Array.isArray(settings.shortcuts)) settings.shortcuts = settings.shortcuts.filter(p => p !== folderPath);
    saveSettings(settings);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Create new folder (with a CLAUDE.md so it's a proper project).
// aiKey (optional, v2.12) = the AI picked in the New Project modal.
ipcMain.handle('create-folder', async (event, folderName, aiKey) => {
  // Guard: no projects folder chosen yet (fresh install / first run). Without
  // this, path.join('', name) tried to mkdir a relative path and failed with a
  // cryptic "ENOENT ... mkdir '<name>'". Give a clear next step instead.
  if (!settings.projectRoot || !fs.existsSync(settings.projectRoot)) {
    return { success: false, error: 'Choose your projects folder first — click "Change Folder" at the top of the app.' };
  }
  const fullPath = path.join(settings.projectRoot, folderName);
  if (fs.existsSync(fullPath)) {
    return { success: false, error: 'Folder already exists' };
  }
  try {
    fs.mkdirSync(fullPath, { recursive: true });
    fs.writeFileSync(path.join(fullPath, 'CLAUDE.md'), `# ${folderName}\n\nProject instructions go here.\n`);
    if (settings.createBrainOnNewProject !== false) {
      scaffoldBrain(fullPath, folderName);
    }
    // A real pick (the renderer showed the picker) is written as this project's
    // override — including 'claude' (if the global default is codex and you pick
    // Claude, that pick must stick). aiKey is null when the picker was hidden:
    // no pick was made, so no override — the project follows the global default.
    const pickedAi = sanitizeLaunchCmd(aiKey);
    if (pickedAi) saveLaunchOverride(fullPath, pickedAi);
    // Memory belongs to the project, not the AI: seed AGENTS.md regardless of
    // which AI was picked, so opening this project later with Codex/OpenCode/
    // Local AI finds the same brain/ protocol. Idempotent, never clobbers.
    try {
      if (isMemoryProtocolInstalled()) seedAgentsMd(fullPath, folderName);
    } catch (e) {}
    return { success: true, path: fullPath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Create brain/ folder with starter memory files so Claude's save-state protocol
// works in this project from day one. Matches the convention in the global CLAUDE.md.
function scaffoldBrain(projectPath, projectName) {
  const brainDir = path.join(projectPath, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
  const files = {
    'STATE.md': `# ${projectName} — STATE\n\n## Objective\n<!-- One or two clear, punchy sentences: what is this project for? Keep it short. URLs go in links.md, not here. -->\n\n## In flight\n<!-- What's being worked on right now. Updated as work progresses. -->\n`,
    'next.md': `# next\n\n<!-- Checklist of what's next. Markers: [ ] = not started, [~] = in progress, [?] = done, awaiting the user's OK, [x] = approved & closed. Claude marks finished work [?] (never [x]); only the user closes with [x]. The status report shows and edits these. -->\n\n- [ ] First task goes here\n`,
    'changelog.md': `# changelog\n\n<!-- Append-only log: YYYY-MM-DD — what changed, file paths. -->\n`,
    'decisions.md': `# decisions\n\n<!-- Project decisions with a one-line Why. -->\n`,
    'links.md': `# Key links\n\n<!-- Optional. The project's important/live URLs; shown pinned at the top of the status report as tiles.\n     One bullet per link: - [Name](https://url) — short description\n     Delete this comment and add links once the project has pages/URLs worth surfacing. -->\n`,
    'backlog.md': `# Backlog\n\n<!-- Optional. Macro / future ideas, not yet actionable — kept out of next.md so "Up next" stays focused. Shown as a collapsed card in the status report. One bullet each. -->\n`
  };
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(brainDir, name), body);
  }
}

// Get/set the "create brain/ on new project" toggle (defaults to ON when unset)
ipcMain.handle('get-create-brain-enabled', async () => {
  return settings.createBrainOnNewProject !== false;
});
ipcMain.handle('set-create-brain-enabled', async (event, enabled) => {
  const s = { ...settings, createBrainOnNewProject: !!enabled };
  saveSettings(s);
  return !!enabled;
});

// Get/set "colour terminal tabs by AI" (Windows only; defaults to ON when unset).
// Purely cosmetic — the tab colour matches the tile's Launch button colour.
ipcMain.handle('get-color-terminal-tabs', async () => {
  return settings.colorTerminalTabs !== false;
});
ipcMain.handle('set-color-terminal-tabs', async (event, enabled) => {
  saveSettings({ ...settings, colorTerminalTabs: !!enabled });
  return !!enabled;
});

// Track launched terminal PIDs per project
const launchedTerminals = {};

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

// Which AI CLI the Launch button runs (multi-CLI support).
// Two levels: a global default (Settings) and a per-project override, chosen
// from the tile's ▾ menu and remembered. Commands are inserted into a shell
// line, so they're restricted to a safe charset; anything else → claude.
// The colon is allowed for Ollama model tags (`opencode -m ollama/qwen3.5:9b`).
// Safety: colon is plain text in cmd word position, in AppleScript strings, and
// in shell word position; `"` and `\` stay stripped. Accepted widening: colon +
// `/` makes absolute paths expressible (C:/path/tool.exe) — self-set value,
// same-user privileges, so nothing is gained by "attacking" your own settings.
function sanitizeLaunchCmd(raw) {
  return String(raw || '').replace(/[^A-Za-z0-9 ._\/:-]/g, '').trim();
}
function getLaunchCommand() {
  return sanitizeLaunchCmd(settings.launchCommand) || 'claude';
}
function getLaunchCommandFor(folderPath) {
  const overrides = settings.launchOverrides || {};
  return sanitizeLaunchCmd(overrides[folderPath]) || getLaunchCommand();
}

// ---- AI launcher toggles (v2.12) ----
// Which non-Claude AIs appear in the menus. An explicit true/false in settings
// is the user's choice and always wins. A key that's simply absent (fresh
// install, or an upgrade from pre-2.12) is enabled only if that AI is already
// in use: it's the global default, or some project's remembered override.
// "In use" means the first whitespace-separated word equals the preset key
// exactly ("codex --profile x" counts for codex; "codexy-tool" does not).
const TOGGLEABLE_AIS = ['bedrock', 'codex', 'opencode', 'kimi', 'localai'];
function cmdFirstWord(cmd) { return String(cmd || '').trim().split(/\s+/)[0]; }
// Is this launch still Claude Code, just wired to a different account? Both
// 'claude' and the 'bedrock' preset (Claude Code pointed at a company's AWS
// Bedrock) read CLAUDE.md and must NOT get an AGENTS.md seeded at them.
function isClaudeLaunch(cmd) {
  const w = cmdFirstWord(cmd);
  return w === 'bedrock' || w.startsWith('claude');
}
function aiInUse(key) {
  if (cmdFirstWord(getLaunchCommand()) === key) return true;
  const overrides = settings.launchOverrides || {};
  return Object.values(overrides).some(v => cmdFirstWord(sanitizeLaunchCmd(v)) === key);
}
function getEffectiveEnabledAIs() {
  const stored = settings.enabledAIs || {};
  const out = {};
  for (const key of TOGGLEABLE_AIS) {
    out[key] = typeof stored[key] === 'boolean' ? stored[key] : aiInUse(key);
  }
  return out;
}
ipcMain.handle('get-enabled-ais', async () => getEffectiveEnabledAIs());
ipcMain.handle('set-enabled-ai', async (event, key, enabled) => {
  if (!TOGGLEABLE_AIS.includes(key)) return { enabled: getEffectiveEnabledAIs(), resetDefault: false };
  const enabledAIs = { ...(settings.enabledAIs || {}), [key]: !!enabled };
  const s = { ...settings, enabledAIs };
  // Turning OFF the AI that is the current global default: allowed, but Launch
  // must still do something sensible — fall back to Claude and tell the user.
  let resetDefault = false;
  if (!enabled && cmdFirstWord(sanitizeLaunchCmd(s.launchCommand)) === key) {
    s.launchCommand = 'claude';
    resetDefault = true;
  }
  saveSettings(s);
  return { enabled: getEffectiveEnabledAIs(), resetDefault };
});

// ---- Claude on AWS Bedrock preset (v2.15) ----
// Claude Code, billed to a company's AWS account instead of a personal plan.
// Like 'localai', the key is NOT the command it runs. But unlike localai there
// is NO sensible default: the wrapper script is created by whatever setup guide
// the company wrote, and its name is theirs to choose. So settings.bedrockCommand
// starts EMPTY and empty means "not set up on this machine yet" — never a guess
// at some other company's naming. Sanitized at set-time, so stored == what runs.
function getBedrockCommand() {
  return sanitizeLaunchCmd(settings.bedrockCommand) || '';
}
ipcMain.handle('get-bedrock-command', async () => getBedrockCommand());
ipcMain.handle('set-bedrock-command', async (event, cmd) => {
  const clean = sanitizeLaunchCmd(cmd);
  saveSettings({ ...settings, bedrockCommand: clean });
  return clean;
});
// Rather than make someone type a name they may not remember, look for the
// usual shapes on PATH the first time they switch Bedrock on. These are only
// SEARCH candidates — nothing is ever run or stored unless it actually exists
// on this machine, so a wrong guess costs nothing and is invisible.
const BEDROCK_CANDIDATES = [
  'claude-bedrock', 'claude-aws', 'claude-work', 'claude-corp', 'claude-techm'
];
ipcMain.handle('find-bedrock-command', async () => {
  const hits = await Promise.all(BEDROCK_CANDIDATES.map(c => commandExistsAsync(c)));
  const i = hits.indexOf(true);
  return i === -1 ? '' : BEDROCK_CANDIDATES[i];
});

// ---- Local AI (Ollama) preset (v2.12) ----
// 'localai' is the one preset whose key is NOT the command it runs. The actual
// command lives in settings.localAiCommand (default: opencode, which picks up
// local Ollama models once configured). Sanitized at set-time, like the global
// default, so the stored value always equals what will run.
function getLocalAiCommand() {
  return sanitizeLaunchCmd(settings.localAiCommand) || 'opencode';
}
// Modern local models (Qwen3.5/3.6, GLM, gpt-oss) write out a long private
// train of thought before answering, and it is billed to the same token budget.
// Measured on Keith's 4 GB laptop (qwen3.5:4b, CPU-only) on a one-sentence
// summarisation: 6m44s with it on, ~2s with it off. So we default it OFF --
// the failure mode of ON is a silent app with no output for minutes, which
// reads as broken rather than as thinking. But it is a REAL capability on a
// decent card, so it is a toggle, never a hardcoded off (Keith's call).
// The ONLY thing that works on the OpenAI-compatible /v1 endpoint OpenCode
// uses is `reasoning_effort: "none"` -- `think:false`, a /no_think system
// prompt, `PARAMETER think false` and `chat_template_kwargs.enable_thinking`
// were all tested on 2026-08-06 and all still thought. Don't re-try them.
function getLocalAiThinking() {
  return settings.localAiThinking === true;   // absent = off
}
const NO_THINK = { reasoning_effort: 'none' };
ipcMain.handle('get-local-ai-thinking', async () => getLocalAiThinking());
ipcMain.handle('set-local-ai-thinking', async (event, on) => {
  saveSettings({ ...settings, localAiThinking: !!on });
  // Our own local-only config is rewritten from scratch, so it picks the new
  // answer up on the next launch; refresh it now so Settings reflects reality.
  listOllamaModels().then(tags => { if (tags.length) writeLocalOnlyOpenCodeConfig(tags); });
  return getLocalAiThinking();
});

ipcMain.handle('get-local-ai-command', async () => getLocalAiCommand());
ipcMain.handle('set-local-ai-command', async (event, cmd) => {
  const clean = sanitizeLaunchCmd(cmd) || 'opencode';
  saveSettings({ ...settings, localAiCommand: clean });
  return clean;
});
// Late resolution, at the execution site ONLY. The getters above stay pure so
// menus, tiles, and the Settings select keep seeing the stored 'localai' key
// (resolution in the getters would let the custom-command input round-trip the
// resolved string back into storage, destroying the setting). Single,
// non-recursive substitution: localAiCommand = 'localai' runs literally.
// ---- Kimi Code CLI preset ----
// Moonshot's own terminal, signed in with a Kimi membership via /login (no API
// key). Its official installer puts it in ~/.kimi-code/bin and adds that to the
// user PATH — but our process PATH (and an already-running Windows Terminal's)
// is frozen, so right after an install bare `kimi` isn't found. Fall back to
// the installer's known location. Skipped when HOME has a space: the command is
// interpolated unquoted into the terminal launch line.
const KIMI_INSTALL_BIN = path.join(HOME, '.kimi-code', 'bin', IS_WIN ? 'kimi.exe' : 'kimi');
function kimiInstalledAtDefault() {
  return !/\s/.test(KIMI_INSTALL_BIN) && fs.existsSync(KIMI_INSTALL_BIN);
}
function getKimiExecCommand() {
  if (commandExists('kimi')) return 'kimi';
  return kimiInstalledAtDefault() ? KIMI_INSTALL_BIN.replace(/\\/g, '/') : 'kimi';
}

// ---- Claude Code installed but not on PATH ----
// Claude's native installer puts claude in ~/.local/bin, but on some PCs it
// never adds that folder to the user PATH (seen 2026-10-27 on a fresh Windows
// 11 PC: install "complete", yet the dashboard kept showing the install screen
// even after a restart). Our own PATH is also frozen at launch, so even a
// correct install isn't seen until the dashboard restarts. Fall back to the
// installer's known location: put the folder on our PATH (so summaries and a
// fresh terminal find it), persist it to the Windows user PATH (so the user's
// own terminals do too — same fix as the manual one-liner), and launch by full
// path for the rest of the session (an already-running Windows Terminal keeps
// its old PATH). Returns true once claude is known to live there.
const CLAUDE_INSTALL_DIR = path.join(HOME, '.local', 'bin');
const CLAUDE_INSTALL_BIN = path.join(CLAUDE_INSTALL_DIR, IS_WIN ? 'claude.exe' : 'claude');
let claudeFoundOffPath = false;
function ensureClaudeOnPath() {
  if (claudeFoundOffPath) return true;
  if (commandExists('claude')) { foundBins.claude = true; return false; }
  if (!fs.existsSync(CLAUDE_INSTALL_BIN)) return false;
  claudeFoundOffPath = true;
  process.env.PATH = CLAUDE_INSTALL_DIR + path.delimiter + (process.env.PATH || '');
  if (IS_WIN) {
    const d = CLAUDE_INSTALL_DIR.replace(/'/g, "''");
    const ps = `$d='${d}'; $p=[Environment]::GetEnvironmentVariable('Path','User'); ` +
      `if (-not (($p -split ';') -contains $d)) { [Environment]::SetEnvironmentVariable('Path', ("$p".TrimEnd(';') + ';' + $d).TrimStart(';'), 'User') }`;
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], () => {});
  }
  return true;
}

function resolveLaunchCmdForExec(cmd) {
  if (cmd === 'localai') return getLocalAiCommand();
  if (cmd === 'kimi') return getKimiExecCommand();
  if (cmd === 'bedrock') return getBedrockCommand() || cmd;
  return cmd;
}

// Windows-only: tint the Windows Terminal tab to match the tile's Launch button
// so a glance at the taskbar/terminal says which AI is running there. Keyed on
// the STORED command (preset key or custom string) by EXACT match, exactly like
// the renderer's aiKey() → tile colour, so the tab and the button always agree.
// Values are a fixed hex whitelist (no user input reaches the shell here).
// Claude is intentionally absent: Keith wants the default AI's tab left plain
// (no tint / default black), so a COLOURED tab always means "not Claude".
const AI_TAB_COLORS = {
  bedrock:  '#ff9900',
  codex:    '#2f6fe4',
  opencode: '#16a34a',
  kimi:     '#0891b2',
  localai:  '#d97706'
};
function aiTabColor(cmd) {
  if (cmd === 'claude') return null;      // Claude = no tint (default black tab)
  return AI_TAB_COLORS[cmd] || '#6d4aa8'; // anything else non-preset = custom (purple)
}

// Which models has the user downloaded in Ollama? (`ollama list`, first column,
// minus embedding models — those can't chat.) Empty array on any failure:
// ollama missing, service down, or installed after launch (PATH is frozen).
function listOllamaModels() {
  return new Promise(resolve => {
    execFile('ollama', ['list'], { timeout: 10000 }, (err, stdout) => {
      if (err) return resolve([]);
      const tags = String(stdout).split('\n').slice(1)
        .map(l => l.trim().split(/\s+/)[0])
        .filter(t => t && !/embed/i.test(t));
      resolve(tags);
    });
  });
}

// Bridge those models into OpenCode's own config so they appear inside
// OpenCode's /models picker — the one step a non-technical user could never be
// expected to do by hand (hand-editing ~/.config/opencode/opencode.json).
// Merge-only and idempotent: never removes or rewrites anything the user has;
// an unparseable config is left strictly alone.
const OPENCODE_CONFIG = path.join(HOME, '.config', 'opencode', 'opencode.json');

// Turn a raw Ollama tag into something readable in OpenCode's model picker:
// qwen3.6:35b -> "Qwen 3.6 35B (local)", gemma4:e4b-it-qat -> "Gemma 4 E4B IT
// QAT (local)", llama3:latest -> "Llama 3 (local)". Cosmetic only.
function prettyModelName(tag) {
  const cap = s => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
  const [family, variant] = String(tag).split(':');
  const famParts = family.split('-');
  // Split letters from digits only on a single-token family, so "qwen3.6"
  // becomes "Qwen 3.6" without mangling "deepseek-r1" into "Deepseek-R 1".
  const fam = famParts.length === 1
    ? cap(family).replace(/([A-Za-z])(\d)/, '$1 $2')
    : famParts.map(cap).join('-');
  // Short chunks are acronyms/sizes (9b, e4b, it, qat); longer ones are words.
  const size = (!variant || variant === 'latest') ? ''
    : variant.split('-').map(p => (p.length <= 4 ? p.toUpperCase() : cap(p))).join(' ');
  return [fam, size].filter(Boolean).join(' ') + ' (local)';
}
function syncOllamaIntoOpenCode(tags) {
  try {
    let cfg = { $schema: 'https://opencode.ai/config.json' };
    if (fs.existsSync(OPENCODE_CONFIG)) {
      cfg = JSON.parse(fs.readFileSync(OPENCODE_CONFIG, 'utf-8'));
    }
    if (typeof cfg !== 'object' || cfg === null || Array.isArray(cfg)) return;
    cfg.provider = cfg.provider || {};
    // NOTE: unlike our own local-only file, this one is the USER'S. The
    // no-think option is written only when we CREATE an entry -- never onto an
    // entry that already exists, because that would silently overwrite their
    // own choice. Toggling thinking in Settings therefore does not rewrite
    // this file; it governs Launch Local AI, which reads the file above.
    const think = getLocalAiThinking();
    const p = cfg.provider.ollama = cfg.provider.ollama || {
      npm: '@ai-sdk/openai-compatible',
      name: 'Ollama (local)',
      options: think
        ? { baseURL: 'http://127.0.0.1:11434/v1' }
        : { baseURL: 'http://127.0.0.1:11434/v1', ...NO_THINK }
    };
    p.models = p.models || {};
    let added = false;
    for (const tag of tags) {
      if (!p.models[tag]) {
        p.models[tag] = { name: prettyModelName(tag), tools: true };
        if (!think) p.models[tag].options = { ...NO_THINK };
        added = true;
      } else if (p.models[tag].name === `${tag} (local)`) {
        // Exactly the name an older build of ours generated -> ours to tidy.
        // Any other name is the user's and is never touched.
        p.models[tag].name = prettyModelName(tag);
        added = true;
      }
    }
    if (!added) return;
    fs.mkdirSync(path.dirname(OPENCODE_CONFIG), { recursive: true });
    fs.writeFileSync(OPENCODE_CONFIG, JSON.stringify(cfg, null, 2) + '\n');
  } catch (e) {}
}

// "Launch Local AI" and "Launch OpenCode" run the SAME program, so without this
// a user could hit /model inside Local AI, pick a cloud model, and silently be
// back to paying per token — the one thing that button promises you're not.
// Fix: Local AI runs against its OWN config file (OPENCODE_CONFIG env var),
// which lists ONLY the Ollama provider (`enabled_providers`), so /model offers
// nothing but what's on this computer. Plain OpenCode keeps the full list.
//
// This file is entirely ours (unlike OPENCODE_CONFIG above, which is the user's
// and is only ever merged into) — rewritten from scratch each time, never read.
const OPENCODE_LOCAL_CONFIG = path.join(HOME, '.config', 'opencode', 'opencode-local.json');
function writeLocalOnlyOpenCodeConfig(tags) {
  try {
    if (!tags.length) return null;
    // Thinking off => stamp reasoning_effort at BOTH levels. Provider-level
    // alone is not reliably applied per request, and model-level alone misses
    // any model added to the picker later, so both go in. Thinking on => the
    // key is simply absent, which is the models' own default.
    const think = getLocalAiThinking();
    const models = {};
    for (const tag of tags) {
      models[tag] = { name: prettyModelName(tag), tools: true };
      if (!think) models[tag].options = { ...NO_THINK };
    }
    const cfg = {
      $schema: 'https://opencode.ai/config.json',
      // Written by Terminal Project Dashboard — safe to delete; it is regenerated.
      enabled_providers: ['ollama'],
      provider: {
        ollama: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Ollama (local)',
          options: think
            ? { baseURL: 'http://127.0.0.1:11434/v1' }
            : { baseURL: 'http://127.0.0.1:11434/v1', ...NO_THINK },
          models
        }
      }
    };
    fs.mkdirSync(path.dirname(OPENCODE_LOCAL_CONFIG), { recursive: true });
    fs.writeFileSync(OPENCODE_LOCAL_CONFIG, JSON.stringify(cfg, null, 2) + '\n');
    return OPENCODE_LOCAL_CONFIG;
  } catch (e) { return null; }
}

// The Settings dropdown: local models to offer + the current Local AI command.
// Fetching also runs the OpenCode bridge, so simply opening Settings with the
// toggle on keeps OpenCode's picker in step with what's downloaded in Ollama.
ipcMain.handle('get-local-ai-models', async () => {
  const models = await listOllamaModels();
  if (models.length) {
    syncOllamaIntoOpenCode(models);
    writeLocalOnlyOpenCodeConfig(models);
  }
  return { models, current: getLocalAiCommand() };
});

ipcMain.handle('get-launch-setup', async () => ({
  global: getLaunchCommand(),
  overrides: settings.launchOverrides || {},
  enabled: getEffectiveEnabledAIs()
}));
ipcMain.handle('set-launch-command', async (event, cmd) => {
  const clean = sanitizeLaunchCmd(cmd) || 'claude';
  const s = { ...settings, launchCommand: clean };
  saveSettings(s);
  return clean;
});

// Open folder in terminal and start the chosen AI CLI (Claude Code by default).
// aiCmd (optional) comes from the tile's ▾ menu: launch with that AI now AND
// remember it as this project's choice. Without it, the project's remembered
// choice (or the global default) applies.
// Is a command's binary actually on this machine? Windows checks the app's
// PATH via `where`; mac asks a login shell (GUI apps don't inherit login PATH).
// NOTE: the app process's PATH is frozen at launch, so after installing Claude
// Code the user must restart the dashboard — the install screen says so.
const foundBins = {};
function commandExists(bin) {
  if (!/^[A-Za-z0-9._-]+$/.test(bin)) return true; // odd name — let the terminal try it
  try {
    if (IS_MAC) {
      execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', `command -v ${bin}`], { stdio: 'ignore' });
    } else {
      execFileSync('where', [bin], { stdio: 'ignore' });
    }
    return true;
  } catch (e) { return false; }
}

// Async twin of commandExists, for the Settings detection badges. The sync
// version blocks (on mac it spawns a login shell PER binary) — fine for the
// single check in open-terminal, but checking 4 binaries serially inside a
// handle() would freeze the main process. These run in parallel instead.
function commandExistsAsync(bin) {
  return new Promise(resolve => {
    if (!/^[A-Za-z0-9._-]+$/.test(bin)) return resolve(true);
    if (IS_MAC) execFile(process.env.SHELL || '/bin/zsh', ['-ilc', `command -v ${bin}`], err => resolve(!err));
    else execFile('where', [bin], err => resolve(!err));
  });
}
// Which AI CLIs are actually on this machine (for the Settings badges).
// localaiBin = the first word of the resolved Local AI command (its "✓ installed"
// additionally needs ollama; bin-without-ollama shows "needs Ollama" instead).
// Re-run on each Settings open — but PATH is frozen until app restart.
ipcMain.handle('detect-ai-clis', async () => {
  const localBin = cmdFirstWord(getLocalAiCommand()) || 'opencode';
  const bedBin = cmdFirstWord(getBedrockCommand());
  const [codex, opencode, ollama, localaiBin, bedrockBin, kimiOnPath] = await Promise.all([
    commandExistsAsync('codex'),
    commandExistsAsync('opencode'),
    commandExistsAsync('ollama'),
    commandExistsAsync(localBin),
    bedBin ? commandExistsAsync(bedBin) : Promise.resolve(false),
    commandExistsAsync('kimi')
  ]);
  const kimi = kimiOnPath || kimiInstalledAtDefault();
  return { codex, opencode, ollama, localaiBin, bedrockBin, kimi };
});

// One implementation for "remember this AI for this project" — used by the
// tile's ▾ pick (open-terminal) and by New Project's AI picker (create-folder).
function saveLaunchOverride(folderPath, cmd) {
  const overrides = { ...(settings.launchOverrides || {}), [folderPath]: cmd };
  saveSettings({ ...settings, launchOverrides: overrides });
}

ipcMain.handle('open-terminal', async (event, folderPath, aiCmd) => {
  const projectName = path.basename(folderPath);

  let launchCmd = sanitizeLaunchCmd(aiCmd);
  if (launchCmd) {
    saveLaunchOverride(folderPath, launchCmd);
  } else {
    launchCmd = getLaunchCommandFor(folderPath);
  }

  // Local AI needs its engine running the models: launching OpenCode against a
  // missing Ollama would just error in the terminal — catch it here so the
  // helper modal shows the Ollama guidance instead. Keyed off the STORED value;
  // storedCmd also drives the AGENTS.md branch below ('localai' → not Claude).
  const storedCmd = launchCmd;
  // Bedrock with no command named yet: there is nothing to run, and resolving
  // it would exec the bare key. Send the renderer to the setup modal instead.
  if (storedCmd === 'bedrock' && !getBedrockCommand()) {
    return { missingCmd: 'bedrock', bedrockUnset: true, isMac: IS_MAC };
  }
  if (storedCmd === 'localai' && !commandExists('ollama')) {
    return { missingCmd: 'ollama', isMac: IS_MAC };
  }
  // Refresh both configs for models pulled since Settings last ran the bridge.
  // AWAITED (unlike the old fire-and-forget) because the local-only config must
  // exist on disk BEFORE we point this launch at it — otherwise the very first
  // Local AI launch would fall back to the full cloud model list. Ollama is
  // already confirmed installed above, so `ollama list` returns promptly.
  let localOnlyCfg = null;
  if (storedCmd === 'localai') {
    const tags = await listOllamaModels();
    if (tags.length) {
      syncOllamaIntoOpenCode(tags);
      localOnlyCfg = writeLocalOnlyOpenCodeConfig(tags);
    }
  }
  launchCmd = resolveLaunchCmdForExec(launchCmd);
  // Claude installed but its folder isn't on PATH — run it by full path (see
  // ensureClaudeOnPath). Skipped when HOME has a space: the command is
  // interpolated unquoted into the terminal launch line.
  if (cmdFirstWord(launchCmd) === 'claude' && !foundBins.claude && ensureClaudeOnPath()
      && !/\s/.test(CLAUDE_INSTALL_BIN)) {
    launchCmd = CLAUDE_INSTALL_BIN.replace(/\\/g, '/') + launchCmd.trim().slice('claude'.length);
  }

  // First-run friends often don't have the AI installed yet. Catch that HERE
  // and tell the renderer, instead of opening a terminal that just prints
  // "'claude' is not recognized" at a blinking cursor. Only positive results
  // are cached: a "not found" must re-check so the Try-again button works.
  const bin = launchCmd.trim().split(/\s+/)[0];
  if (!foundBins[bin]) {
    if (commandExists(bin)) foundBins[bin] = true;
    else return { missingCmd: bin, isMac: IS_MAC };
  }

  // Auto-set-up memory: the first time you launch a project that has no brain/
  // folder yet, scaffold one (unless you turned this off in Settings). So even
  // folders made OUTSIDE the app get memory the moment you open them — zero setup.
  try {
    if (settings.createBrainOnNewProject !== false && !fs.existsSync(path.join(folderPath, 'brain'))) {
      scaffoldBrain(folderPath, projectName);
    }
  } catch (e) {}

  // ...and give a project that runs a non-Claude AI an AGENTS.md carrying that
  // same protocol, so the brain/ folder we just made is actually understood.
  // Gated on the user having opted into the memory protocol at all.
  try {
    if (!isClaudeLaunch(storedCmd) && isMemoryProtocolInstalled()) {
      seedAgentsMd(folderPath, projectName);
    }
  } catch (e) {}

  if (IS_MAC) {
    // macOS: open Terminal.app and run `claude` in the project folder via
    // AppleScript. `do script` runs the command in a login shell, so `claude`
    // is found on PATH (unlike a bare spawn from a GUI app). Running `do script`
    // BEFORE `activate` avoids Terminal opening a stray empty window when it
    // wasn't already running. `quoted form of` shell-escapes the path safely.
    const asPath = String(folderPath).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    // Local AI only: run against the local-only config so /model can't reach the
    // cloud. Single-quoted for the shell (the path is ours, HOME-derived, and
    // contains no quotes); sits inside the AppleScript double-quoted literal.
    const envPrefix = localOnlyCfg ? `OPENCODE_CONFIG='${localOnlyCfg}' ` : '';
    const scriptLines = [
      'tell application "Terminal"',
      `  do script ("cd " & quoted form of "${asPath}" & " && ${envPrefix}${launchCmd}")`,
      '  activate',
      'end tell'
    ];
    const args = [];
    scriptLines.forEach(l => { args.push('-e', l); });
    execFile('osascript', args, () => {});
    return { alreadyOpen: false };
  }

  // Windows: reuse an already-open terminal for this project if its process is
  // still alive, bringing that window to the foreground instead of opening a
  // duplicate. (PID tracking is meaningful on Windows; on macOS the launcher
  // exits immediately, so the mac path above simply opens a fresh tab.)
  // An explicit ▾ pick means "launch THIS AI now" — skip the reuse-existing-
  // window shortcut so the new AI actually starts (old terminal stays open).
  const existing = sanitizeLaunchCmd(aiCmd) ? null : launchedTerminals[folderPath];
  if (existing && isProcessRunning(existing)) {
    // Try to bring existing terminal window to front
    exec(`powershell -Command "(Get-Process -Id ${existing} -ErrorAction SilentlyContinue | ForEach-Object { $_.MainWindowHandle })" `, (err, stdout) => {
      const hwnd = stdout.trim();
      if (hwnd && hwnd !== '0') {
        exec(`powershell -Command "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Win { [DllImport(\\"user32.dll\\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\\"user32.dll\\")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow); }'; [Win]::ShowWindow([IntPtr]${hwnd}, 9); [Win]::SetForegroundWindow([IntPtr]${hwnd})"`);
      }
    });
    return { alreadyOpen: true };
  }

  // Launch new terminal with project name as tab title. Optionally tint the tab
  // to match the AI (Settings toggle, ON by default). storedCmd is the pre-
  // resolution value the tile colours by, so tab and button always agree.
  const tabColor = settings.colorTerminalTabs !== false ? aiTabColor(storedCmd) : null;
  const tabColorArg = tabColor ? `--tabColor "${tabColor}" ` : ''; // Claude/off = no tint
  // Local AI only: point this one terminal at the local-only config (see
  // writeLocalOnlyOpenCodeConfig). It can't go through exec's `env` option —
  // when Windows Terminal is already running, `wt` hands the request to that
  // EXISTING process, which spawns the tab with its own (stale) environment.
  // So the `set` runs inside the new shell instead. The whole thing is double-
  // quoted, which stops the OUTER cmd.exe from splitting on `&&` (same trick
  // the `start cmd /k "cd /d … && …"` fallback below already relies on).
  // NOTE the missing space before `&&`: `set A=b && c` would store "b " with a
  // trailing space (fatal for a path); `set A=b&& c` stores exactly "b". And
  // only ONE pair of quotes — nesting quotes inside would confuse cmd's parser.
  const setCfg = localOnlyCfg ? `set OPENCODE_CONFIG=${localOnlyCfg}&& ` : '';
  const cmdTail = localOnlyCfg ? `"${setCfg}${launchCmd}"` : launchCmd;
  const child = exec(`wt --title "${projectName}" ${tabColorArg}--suppressApplicationTitle -d "${folderPath}" cmd /k ${cmdTail}`, (err) => {
    if (err) {
      const fallback = exec(`start cmd /k "cd /d ${folderPath} && ${setCfg}${launchCmd}"`);
      if (fallback.pid) launchedTerminals[folderPath] = fallback.pid;
    }
  });
  if (child.pid) launchedTerminals[folderPath] = child.pid;
  return { alreadyOpen: false };
});

// Open the project's instructions file. CLAUDE.md first; if the project uses
// the cross-tool AGENTS.md standard (Codex, OpenCode, etc.) open that instead.
// Creating fresh: CLAUDE.md when the launch AI is claude, else AGENTS.md.
ipcMain.handle('open-claude-md', async (event, folderPath) => {
  const claudeMdPath = path.join(folderPath, 'CLAUDE.md');
  const agentsMdPath = path.join(folderPath, 'AGENTS.md');
  if (fs.existsSync(claudeMdPath)) return void shell.openPath(claudeMdPath);
  if (fs.existsSync(agentsMdPath)) return void shell.openPath(agentsMdPath);
  const projectName = path.basename(folderPath);
  if (isClaudeLaunch(getLaunchCommandFor(folderPath))) {
    fs.writeFileSync(claudeMdPath, agentsMdStub(projectName));
    return void shell.openPath(claudeMdPath);
  }
  // A fresh AGENTS.md gets the memory protocol baked in (same opt-in gate).
  if (!isMemoryProtocolInstalled()) {
    fs.writeFileSync(agentsMdPath, agentsMdStub(projectName));
    return void shell.openPath(agentsMdPath);
  }
  shell.openPath(seedAgentsMd(folderPath, projectName));
});

// Open global CLAUDE.md
ipcMain.handle('open-global-claude-md', async () => {
  if (fs.existsSync(GLOBAL_CLAUDE_MD)) {
    shell.openPath(GLOBAL_CLAUDE_MD);
  }
});

// Open folder in file explorer
ipcMain.handle('open-explorer', async (event, folderPath) => {
  shell.openPath(folderPath);
});

// Open an external URL in the user's default browser
ipcMain.handle('open-external', async (event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
});

// Test beep sound
ipcMain.handle('test-beep', async () => {
  if (IS_WIN) exec('powershell.exe -Command "[Console]::Beep(1000, 400)"');
  else execFile('osascript', ['-e', 'beep']);   // macOS
});

// Get beep-on-prompt hook status
ipcMain.handle('get-beep-enabled', async () => {
  try {
    if (!fs.existsSync(CLAUDE_SETTINGS_PATH)) return false;
    const data = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf-8'));
    const notifs = data.hooks && data.hooks.Notification;
    if (!Array.isArray(notifs)) return false;
    return notifs.some(n =>
      Array.isArray(n.hooks) && n.hooks.some(h => h.command && /beep|afplay/i.test(h.command))
    );
  } catch (e) { return false; }
});

// Toggle beep-on-prompt hook
ipcMain.handle('set-beep-enabled', async (event, enabled) => {
  let data = {};
  try {
    if (fs.existsSync(CLAUDE_SETTINGS_PATH)) {
      data = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf-8'));
    }
  } catch (e) {}

  if (!data.hooks) data.hooks = {};
  if (!Array.isArray(data.hooks.Notification)) data.hooks.Notification = [];

  // Remove any existing beep hooks (matches both the Windows PowerShell beep
  // and the macOS osascript/afplay beep so the toggle stays consistent per-OS)
  data.hooks.Notification = data.hooks.Notification.filter(n =>
    !(Array.isArray(n.hooks) && n.hooks.some(h => h.command && /beep|afplay/i.test(h.command)))
  );

  if (enabled) {
    data.hooks.Notification.push({
      matcher: '',
      hooks: [{
        type: 'command',
        command: IS_WIN
          ? 'powershell.exe -Command "[Console]::Beep(1000, 400)"'
          : 'osascript -e beep'
      }]
    });
  }

  // Clean up empty arrays
  if (data.hooks.Notification.length === 0) delete data.hooks.Notification;
  if (Object.keys(data.hooks).length === 0) delete data.hooks;

  const dir = path.dirname(CLAUDE_SETTINGS_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CLAUDE_SETTINGS_PATH, JSON.stringify(data, null, 2));
  return enabled;
});

// ---- Memory protocol (writes brain/ instructions into the user's global CLAUDE.md) ----

function isMemoryProtocolInstalled() {
  try {
    if (!fs.existsSync(GLOBAL_CLAUDE_MD)) return false;
    const content = fs.readFileSync(GLOBAL_CLAUDE_MD, 'utf-8');
    // Treat as installed if our marker is present, OR if the user already has
    // a "## Memory protocol" section (so power users like Keith aren't prompted).
    return content.includes(MEMORY_PROTOCOL_BEGIN) || /^##\s+Memory protocol\b/m.test(content);
  } catch (e) { return false; }
}

function installMemoryProtocol() {
  const dir = path.dirname(GLOBAL_CLAUDE_MD);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  let content = '';
  if (fs.existsSync(GLOBAL_CLAUDE_MD)) {
    content = fs.readFileSync(GLOBAL_CLAUDE_MD, 'utf-8');
    if (content.includes(MEMORY_PROTOCOL_BEGIN)) return true; // already there
  }
  const sep = content.length > 0 ? (content.endsWith('\n') ? '\n' : '\n\n') : '';
  fs.writeFileSync(GLOBAL_CLAUDE_MD, content + sep + MEMORY_PROTOCOL_TEMPLATE + '\n');
  return true;
}

function removeMemoryProtocol() {
  if (!fs.existsSync(GLOBAL_CLAUDE_MD)) return false;
  const content = fs.readFileSync(GLOBAL_CLAUDE_MD, 'utf-8');
  // Strip the marked block plus any blank line padding around it. Idempotent.
  const re = new RegExp(
    '\\n*' + MEMORY_PROTOCOL_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
    '[\\s\\S]*?' + MEMORY_PROTOCOL_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\n*',
    'g'
  );
  const stripped = content.replace(re, '\n');
  fs.writeFileSync(GLOBAL_CLAUDE_MD, stripped);
  return false;
}

ipcMain.handle('get-memory-protocol-installed', async () => {
  return isMemoryProtocolInstalled();
});

ipcMain.handle('set-memory-protocol-installed', async (event, enabled) => {
  return enabled ? installMemoryProtocol() : removeMemoryProtocol();
});

ipcMain.handle('get-memory-prompt-dismissed', async () => {
  return settings.memoryPromptDismissed === true;
});

ipcMain.handle('set-memory-prompt-dismissed', async (event, dismissed) => {
  const s = { ...settings, memoryPromptDismissed: !!dismissed };
  saveSettings(s);
  return !!dismissed;
});

// ---- Summary generation (calls `claude -p` headlessly) ----

const SUMMARY_PROMPT =
  'You are a labeling tool, not a chatbot. Read this project (CLAUDE.md, README, package.json, src files, configs) ' +
  'and output ONE declarative sentence (max 20 words) saying what this project is. Be specific — name actual domain ' +
  'names, business names, clients, or distinctive identifiers. ' +
  'GOOD: "Static HTML site for imperabusinessservices.com deployed via SFTP to IONOS." ' +
  'GOOD: "Next.js sites for eighteeneightdallas.com, eighteeneightwv.com, and eighteeneightphv.com salons." ' +
  'BAD: "What would you like me to look at?" ' +
  'BAD: "Looking at this project, I see..." ' +
  'BAD: "1. Option one 2. Option two" ' +
  'NEVER ask a question. NEVER offer options. NEVER explain what you\'re doing. ' +
  'If empty/unclear, output exactly: NO_SUMMARY ' +
  'Output the sentence and nothing else.';

const MAX_CONCURRENT_SUMMARIES = 2;
let activeSummaryJobs = 0;
const summaryQueue = [];

function processSummaryQueue() {
  while (activeSummaryJobs < MAX_CONCURRENT_SUMMARIES && summaryQueue.length > 0) {
    const job = summaryQueue.shift();
    activeSummaryJobs++;
    runSummaryJob(job);
  }
}

// Strip Claude's conversational preamble and take just the first declarative sentence.
// Returns '' if the output looks conversational (questions, lists, "what would you like" etc.).
function cleanSummaryOutput(raw) {
  if (!raw) return '';
  let text = raw.trim();

  // Strip code-fences and markdown emphasis
  text = text.replace(/^```[a-z]*\s*/i, '').replace(/\s*```\s*$/i, '');
  text = text.replace(/\*+/g, '').replace(/_+/g, '');
  text = text.replace(/\s+/g, ' ').trim();

  // Bail on dead-giveaway conversational patterns anywhere in the response
  const conversationalRedFlags = [
    /\bwould you like\b/i,
    /\bwhat would you\b/i,
    /\bcan you (?:tell|share|give|paste|provide)\b/i,
    /\b(?:could you|can you) (?:tell|give|share)\b/i,
    /\bplease (?:share|provide|specify|tell)\b/i,
    /\bnothing (?:to examine|here to)\b/i,
    /\bwhat (?:do you|would you|file|folder|topic|project)\b/i,
    /\bwhich (?:file|folder|module|page|project)\b/i,
    /\bdid you mean\b/i,
    /\b(?:happy|here) to (?:help|examine|look)\b/i,
    /\bI'?ll wait\b/i,
    /\bI need (?:a bit|more)\b/i
  ];
  for (const re of conversationalRedFlags) {
    if (re.test(text)) return '';
  }

  // Strip leading conversational openers (try to recover a usable sentence)
  if (/^(["'`]?(?:looking|examining|i see|i notice|i'?m|let me|this appears|this is|hmm|sure|here|okay|ok|the (?:project|directory|folder))\b)/i.test(text)) {
    const colonIdx = text.indexOf(':');
    const dashIdx = text.indexOf('—');
    let cut = -1;
    if (colonIdx > 0 && colonIdx < 80) cut = colonIdx;
    if (dashIdx > 0 && dashIdx < 80 && (cut < 0 || dashIdx < cut)) cut = dashIdx;
    if (cut > 0) text = text.slice(cut + 1).trim();
  }

  // Numbered list as first content → give up
  if (/^\s*\d+\.\s+/.test(text) || /\b\d+\.\s+\*?\*?\w/.test(text.slice(0, 80))) {
    return '';
  }

  // Strip surrounding quotes
  text = text.replace(/^["'`]+|["'`]+$/g, '').trim();

  // Take just the first sentence
  const sentenceMatch = text.match(/^[^.!?]+[.!?]/);
  if (sentenceMatch) {
    text = sentenceMatch[0].trim();
  } else {
    text = text.slice(0, 200).trim();
  }

  // If the first sentence (or full text) is itself a question → bail
  if (/\?\s*$/.test(text) || /^(?:what|which|can|could|would|do|does|is\s+there|are\s+there)\b/i.test(text)) {
    return '';
  }

  // Reject suspiciously short or generic
  if (text.length < 12) return '';

  // Final length cap
  if (text.length > 240) text = text.slice(0, 237).trimEnd() + '...';

  return text;
}

function runSummaryJob({ folderPath, resolve }) {
  let stdout = '';
  let stderr = '';
  let proc;
  try {
    // Pipe the prompt via stdin instead of passing as arg — avoids Windows
    // cmd shell mangling double quotes / em-dashes in the prompt text.
    if (IS_MAC) {
      // A GUI-launched mac app doesn't inherit the login-shell PATH, so a bare
      // `claude` often isn't found. Run it through a login shell so PATH is
      // loaded; the prompt still pipes in via stdin.
      const shellBin = process.env.SHELL || '/bin/zsh';
      proc = spawn(shellBin, ['-ilc', 'claude -p'], { cwd: folderPath });
    } else {
      proc = spawn('claude', ['-p'], {
        cwd: folderPath,
        shell: true,
        windowsHide: true
      });
    }
  } catch (err) {
    activeSummaryJobs--;
    processSummaryQueue();
    resolve({ success: false, error: 'Could not start claude CLI: ' + err.message });
    return;
  }

  const timer = setTimeout(() => {
    try { proc.kill(); } catch (e) {}
  }, 120000);

  try {
    proc.stdin.write(SUMMARY_PROMPT);
    proc.stdin.end();
  } catch (err) {
    // stdin write failed — process probably died
  }

  proc.stdout.on('data', (d) => { stdout += d.toString(); });
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  proc.on('error', (err) => {
    clearTimeout(timer);
    activeSummaryJobs--;
    processSummaryQueue();
    resolve({ success: false, error: err.message });
  });

  proc.on('close', (code) => {
    clearTimeout(timer);
    activeSummaryJobs--;
    processSummaryQueue();
    if (code !== 0) {
      resolve({ success: false, error: (stderr.trim() || `claude exited with code ${code}`).slice(0, 300) });
      return;
    }
    let summary = cleanSummaryOutput(stdout);
    if (!summary || /^NO_SUMMARY/i.test(summary)) {
      resolve({ success: false, error: 'Could not determine project (try adding a CLAUDE.md)' });
      return;
    }
    if (!settings.summaries) settings.summaries = {};
    settings.summaries[folderPath] = { text: summary, generatedAt: Date.now() };
    saveSettings(settings);
    resolve({ success: true, summary });
  });
}

ipcMain.handle('generate-summary', async (event, folderPath) => {
  return new Promise((resolve) => {
    summaryQueue.push({ folderPath, resolve });
    processSummaryQueue();
  });
});

// ---- Suggest summary from local files (no AI call needed) ----

function encodeProjectPath(folderPath) {
  return folderPath.replace(/[^a-zA-Z0-9-]/g, '-');
}

function isPlaceholderText(text) {
  const t = (text || '').trim();
  if (t.length < 12) return true;
  if (/^project instructions go here\.?$/i.test(t)) return true;
  return false;
}

function extractFirstParagraph(text) {
  if (!text) return '';
  const lines = text.split(/\r?\n/);
  let inFrontmatter = false;
  const collected = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (i === 0 && line === '---') { inFrontmatter = true; continue; }
    if (inFrontmatter) { if (line === '---') inFrontmatter = false; continue; }
    if (!line) { if (collected.length > 0) break; else continue; }
    if (line.startsWith('#')) continue;
    if (line.startsWith('<')) continue;
    if (line.startsWith('```')) break;
    collected.push(line);
    const joined = collected.join(' ');
    if (joined.length > 200) break;
  }
  let out = collected.join(' ').replace(/[*_`]+/g, '').replace(/\s+/g, ' ').trim();
  // Take 1-2 sentences
  const sent = out.match(/^[^.!?]+[.!?](?:\s+[^.!?]+[.!?])?/);
  if (sent && sent[0].length >= 20) out = sent[0].trim();
  return out;
}

function readLatestAiTitle(folderPath) {
  const encoded = encodeProjectPath(folderPath);
  const projDir = path.join(HOME, '.claude', 'projects', encoded);
  if (!fs.existsSync(projDir)) return null;
  let files;
  try {
    files = fs.readdirSync(projDir)
      .filter(f => f.endsWith('.jsonl'))
      .map(f => ({ name: f, mtime: fs.statSync(path.join(projDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
  } catch (e) { return null; }
  for (const file of files) {
    try {
      const content = fs.readFileSync(path.join(projDir, file.name), 'utf-8');
      const lines = content.split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.includes('"type":"ai-title"')) {
          const m = line.match(/"aiTitle":"((?:[^"\\]|\\.)*)"/);
          if (m) {
            try { return JSON.parse('"' + m[1] + '"'); }
            catch (e) { return m[1]; }
          }
        }
      }
    } catch (e) {}
  }
  return null;
}

function suggestSummaryFromFiles(folderPath) {
  let text = null;
  let source = null;

  // 1. CLAUDE.md (if substantive)
  try {
    const p = path.join(folderPath, 'CLAUDE.md');
    if (fs.existsSync(p)) {
      const para = extractFirstParagraph(fs.readFileSync(p, 'utf-8'));
      if (para && !isPlaceholderText(para)) { text = para; source = 'CLAUDE.md'; }
    }
  } catch (e) {}

  // 2. README
  if (!text) {
    for (const name of ['README.md', 'readme.md', 'README', 'Readme.md']) {
      try {
        const p = path.join(folderPath, name);
        if (fs.existsSync(p)) {
          const para = extractFirstParagraph(fs.readFileSync(p, 'utf-8'));
          if (para && !isPlaceholderText(para)) { text = para; source = 'README'; break; }
        }
      } catch (e) {}
    }
  }

  // 3. package.json description
  if (!text) {
    try {
      const p = path.join(folderPath, 'package.json');
      if (fs.existsSync(p)) {
        const pkg = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (pkg.description && pkg.description.trim().length >= 12) {
          text = pkg.description.trim();
          source = 'package.json';
        }
      }
    } catch (e) {}
  }

  // 4. Latest ai-title from Claude Code session files
  if (!text) {
    const title = readLatestAiTitle(folderPath);
    if (title) { text = 'Last session: ' + title; source = 'session'; }
  }

  if (!text) return null;
  if (text.length > 240) text = text.slice(0, 237).trimEnd() + '...';
  return { text, source };
}

ipcMain.handle('suggest-summary', async (event, folderPath) => {
  return suggestSummaryFromFiles(folderPath);
});

ipcMain.handle('set-summary', async (event, folderPath, text) => {
  if (!settings.summaries) settings.summaries = {};
  if (text && text.trim()) {
    settings.summaries[folderPath] = {
      text: text.trim().slice(0, 280),
      generatedAt: Date.now(),
      manual: true
    };
  } else {
    delete settings.summaries[folderPath];
  }
  saveSettings(settings);
  return true;
});

// ---- Status Reports (v2.0) ----
// A friendly HTML status report per project, generated from its brain/ folder.
// Lives at <project>/brain/status-report.html. Template editable from About page.

const STATUS_REPORT_FILENAME = 'status-report.html';
const STATUS_TEMPLATE_PATH = path.join(HOME, '.claude-manager-status-template.html');

const DEFAULT_STATUS_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>{{projectName}} — Status Report</title>
<style>
  :root {
    --bg: #1a1a2e;
    --panel: #16213e;
    --panel-2: #0f1729;
    --text: #e0e0e0;
    --muted: #888;
    --accent: #e94560;
    --accent-soft: rgba(233,69,96,0.12);
    --purple: #b388ff;
    --done: #4ade80;
    --amber: #f5b97d;
    --amber-soft: rgba(245,185,125,0.12);
    --pending: #60a5fa;
    --pending-soft: rgba(96,165,250,0.14);
    --border: rgba(255,255,255,0.1);
  }
  /* Light theme (toggled via the top-right button; default is dark). */
  :root.light {
    --bg: #f5f6f8;
    --panel: #ffffff;
    --panel-2: #eef1f5;
    --text: #1f2430;
    --muted: #6b7280;
    --accent: #d6355a;
    --accent-soft: rgba(214,53,90,0.10);
    --purple: #7c3aed;
    --done: #16a34a;
    --amber: #c2740c;
    --amber-soft: rgba(194,116,12,0.12);
    --pending: #2563eb;
    --pending-soft: rgba(37,99,235,0.12);
    --border: rgba(0,0,0,0.12);
  }
  :root.light .card { box-shadow: 0 2px 10px rgba(0,0,0,0.06); }
  :root.light code { color: #b45309; }
  .head-actions { display: flex; align-items: center; gap: 8px; }
  .theme-toggle {
    background: transparent; border: 1px solid var(--border); color: var(--muted);
    padding: 5px 10px; border-radius: 5px; font-size: 11px; cursor: pointer;
    font-family: inherit; white-space: nowrap;
  }
  .theme-toggle:hover { border-color: var(--purple); color: var(--text); }
  * { box-sizing: border-box; }
  body {
    font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
    background: var(--bg);
    color: var(--text);
    margin: 0;
    padding: 32px 20px 60px;
    line-height: 1.6;
  }
  .wrap { max-width: 880px; margin: 0 auto; }
  header.report-head {
    border-bottom: 2px solid var(--accent);
    padding-bottom: 14px;
    margin-bottom: 24px;
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
    flex-wrap: wrap;
    gap: 10px;
  }
  header.report-head h1 { margin: 0 0 4px 0; font-size: 26px; }
  .meta { color: var(--muted); font-size: 12px; }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 18px 22px;
    margin-bottom: 16px;
    box-shadow: 0 3px 14px rgba(0,0,0,0.30);
  }
  .card h2 {
    color: var(--accent);
    margin: 0 0 12px 0;
    font-size: 16px;
    border-bottom: 1px solid var(--border);
    padding-bottom: 8px;
  }
  /* Collapsible card headers (every section is a <details class="card">) */
  details.card > summary {
    color: var(--accent); font-size: 16px; font-weight: 600;
    cursor: pointer; user-select: none; list-style: none; outline: none;
    border-bottom: 1px solid var(--border); padding-bottom: 8px; margin-bottom: 12px;
    display: flex; align-items: center; gap: 8px;
  }
  details.card > summary::-webkit-details-marker { display: none; }
  details.card > summary::before {
    content: '▾'; font-size: 20px; color: var(--muted); transition: transform 0.15s;
    display: inline-block; width: 20px; line-height: 1;
  }
  details.card:not([open]) > summary::before { content: '▸'; }
  details.card:not([open]) > summary { margin-bottom: 0; border-bottom: none; }
  .card h3 { font-size: 14px; margin: 14px 0 6px; color: var(--purple); }
  .card h4 { font-size: 13px; margin: 12px 0 4px; color: var(--text); }
  .card p { margin: 6px 0; }
  .card .empty { color: var(--muted); font-style: italic; }
  .card ul, .card ol { padding-left: 20px; margin: 6px 0; }
  .card ul.checklist { list-style: none; padding-left: 0; counter-reset: task; }
  .card ul.checklist li {
    padding: 5px 8px; display: flex; align-items: flex-start; gap: 10px;
    border-left: 3px solid transparent; border-radius: 4px;
    transition: background 0.15s, border-color 0.15s;
  }
  /* Number each actionable Up-next item (1. 2. 3. …) */
  .card ul.checklist li:not(.static-cb) { counter-increment: task; }
  .card ul.checklist li:not(.static-cb)::before {
    content: counter(task) '.'; flex-shrink: 0; min-width: 22px; text-align: right;
    color: var(--muted); font-weight: 700; font-variant-numeric: tabular-nums; padding-top: 3px;
  }
  .card ul.checklist input[type="checkbox"] {
    margin-top: 5px; width: 16px; height: 16px; accent-color: var(--accent);
    cursor: pointer; flex-shrink: 0;
  }
  .card ul.checklist label { cursor: pointer; flex: 1; }
  /* Quad-state: 1 = in progress (amber), 2 = done/awaiting your OK (blue),
     3 = approved & closed (green + strikethrough). */
  .card ul.checklist li[data-state="1"] {
    background: var(--amber-soft); border-left-color: var(--amber);
  }
  .card ul.checklist li[data-state="1"] input[type="checkbox"] { accent-color: var(--amber); }
  .card ul.checklist li[data-state="2"] {
    background: var(--pending-soft); border-left-color: var(--pending);
  }
  .card ul.checklist li[data-state="2"] input[type="checkbox"] { accent-color: var(--pending); }
  .card ul.checklist li[data-state="3"] input[type="checkbox"] { accent-color: var(--done); }
  .card ul.checklist li[data-state="3"] label {
    color: var(--muted); text-decoration: line-through;
  }
  .tag {
    font-size: 11px; font-weight: 600; margin-left: 6px; opacity: 0; white-space: nowrap;
  }
  li[data-state="2"] .tag { color: var(--pending); opacity: 1; }
  li[data-state="3"] .tag { color: var(--done); opacity: 1; text-decoration: none; }
  .card li.static-cb { list-style: none; padding: 3px 0; }
  .legend {
    background: var(--panel); border: 1px solid var(--border); border-radius: 8px;
    padding: 10px 16px; margin-bottom: 16px; font-size: 12px; color: var(--muted);
    display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px;
  }
  .legend b { color: var(--text); font-weight: 600; }
  .legend .chip { display: inline-flex; align-items: center; gap: 6px; }
  .legend .dot { width: 11px; height: 11px; border-radius: 3px; display: inline-block; }
  .legend .dot.amber { background: var(--amber); }
  .legend .dot.blue { background: var(--pending); }
  .legend .dot.green { background: var(--done); }
  .legend .dot.empty { background: transparent; border: 1px solid var(--muted); }
  .legend-sub { flex-basis: 100%; margin-top: 2px; opacity: 0.85; }
  /* Tile grid: each link is its own little card with a bold name + description. */
  .links-card .links { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 10px; margin: 4px 0; }
  .links-card .links a {
    display: flex; flex-direction: column; gap: 3px; padding: 12px 14px;
    border: 1px solid var(--border); border-radius: 10px;
    background: rgba(255,255,255,0.02); text-decoration: none; transition: 0.15s;
  }
  .links-card .links a:hover { border-color: var(--purple); background: rgba(179,136,255,0.08); }
  .links-card .links a b { color: var(--purple); font-size: 14px; font-weight: 600; }
  .links-card .links a small { color: var(--muted); font-size: 12px; line-height: 1.4; }
  /* Fallback list style (used if a links.md line can't be parsed into a tile). */
  .links-card ul { list-style: none; padding-left: 0; margin: 4px 0; }
  .links-card li { padding: 7px 2px; border-bottom: 1px solid var(--border); }
  .links-card li:last-child { border-bottom: none; }
  .links-card ul a { color: var(--purple); font-weight: 600; text-decoration: none; }
  .links-card ul a:hover { text-decoration: underline; }
  /* Documents card reuses the .links tile grid; this is just the sort toggle. */
  .docs-sort { display: flex; gap: 6px; margin: 0 0 10px; align-items: center; }
  .docs-sort .lbl { color: var(--muted); font-size: 12px; margin-right: 2px; }
  .docs-sort button {
    background: var(--panel-2); color: var(--muted); border: 1px solid var(--border);
    border-radius: 6px; padding: 3px 10px; font-size: 12px; cursor: pointer; font-family: inherit;
  }
  .docs-sort button.active { color: var(--text); border-color: var(--purple); }
  .progress-text { white-space: nowrap; }
  code {
    background: var(--panel-2); padding: 2px 6px; border-radius: 4px;
    font-size: 13px; color: #f5b97d; font-family: 'Consolas', 'Courier New', monospace;
  }
  textarea.notes {
    width: 100%; min-height: 110px; background: var(--panel-2); color: var(--text);
    border: 1px solid var(--border); border-radius: 6px; padding: 10px;
    font-family: inherit; font-size: 14px; resize: vertical; line-height: 1.5;
  }
  textarea.notes:focus { outline: none; border-color: var(--accent); }
  .save-status {
    font-size: 11px; color: var(--muted); font-style: italic; margin-top: 4px; min-height: 14px;
  }
  details.decisions-toggle summary {
    color: var(--accent); font-size: 16px; font-weight: 600; cursor: pointer;
    padding: 6px 0; user-select: none; list-style: none;
  }
  details.decisions-toggle summary::before { content: '▶ '; font-size: 16px; transition: transform 0.2s; display: inline-block; }
  details.decisions-toggle[open] summary::before { content: '▼ '; }
  .refresh-link {
    background: transparent; border: 1px solid var(--border); color: var(--muted);
    padding: 5px 10px; border-radius: 5px; font-size: 11px; cursor: default;
    text-decoration: none; display: inline-block;
  }
  .progress {
    background: var(--panel-2); border-radius: 6px; padding: 8px 12px;
    margin-top: 8px; display: flex; align-items: center; gap: 12px;
    font-size: 12px; color: var(--muted);
  }
  .progress-bar {
    flex: 1; height: 6px; background: var(--border); border-radius: 3px; overflow: hidden;
  }
  .progress-fill {
    height: 100%; background: var(--accent); width: 0%; transition: width 0.3s;
  }
  footer.report-foot {
    text-align: center; color: var(--muted); font-size: 11px; margin-top: 28px;
    padding-top: 16px; border-top: 1px solid var(--border);
  }
</style>
<script>try{if(localStorage.getItem('crepo-theme')==='light')document.documentElement.classList.add('light');}catch(e){}</script>
</head>
<body>
<!-- CMSR-TEMPLATE-VERSION: 8 -->
<div class="wrap" data-project-key="{{projectKey}}" data-project-path="{{projectPath}}" data-sync-port="{{syncPort}}" data-sync-token="{{syncToken}}">

  <header class="report-head">
    <div>
      <h1>{{projectName}}</h1>
      <div class="meta">Status Report · Last updated {{updatedAt}}</div>
    </div>
    <div class="head-actions">
      <button id="themeToggle" class="theme-toggle" title="Switch light / dark">☀ Light</button>
      <span class="refresh-link" title="Use the dashboard's right-click menu to refresh">↻ Refresh from dashboard</span>
    </div>
  </header>

  <div class="legend">
    <b>Tip:</b> click any checkbox to cycle it ·
    <span class="chip"><span class="dot amber"></span>1 = in progress</span>
    <span class="chip"><span class="dot blue"></span>2 = done, waiting your OK</span>
    <span class="chip"><span class="dot green"></span>3 = approved &amp; closed</span>
    <span class="chip"><span class="dot empty"></span>4 = clear</span>
    <div class="legend-sub">Claude marks things "done, waiting your OK"; only your click closes them. Your clicks save back to <code>brain/next.md</code> while the dashboard is open, so Claude sees them too.</div>
  </div>

  {{linksSection}}
  {{documentsSection}}

  <details class="card" open>
    <summary>🎯 Objective</summary>
    <div class="card-body">{{objective}}</div>
  </details>

  <details class="card" open>
    <summary>➡️ Up next</summary>
    <div class="card-body">{{next}}</div>
  </details>

  {{backlogSection}}

  <details class="card" open>
    <summary>✅ Done so far</summary>
    <div class="card-body">{{done}}</div>
  </details>

  <details class="card" open>
    <summary>📝 My notes</summary>
    <div class="card-body">
      <textarea class="notes" id="notesArea" placeholder="Scratchpad — your typing autosaves to this browser..."></textarea>
      <div class="save-status" id="notesStatus"></div>
    </div>
  </details>

  <details class="card">
    <summary>🧠 Decisions</summary>
    <div class="card-body">{{decisions}}</div>
  </details>

  <footer class="report-foot">
    Generated from this project's <code>brain/</code> folder.<br>
    Ask Claude to update brain files, then right-click the tile in the dashboard and choose Refresh.
  </footer>

</div>

<script>
(function() {
  var wrap = document.querySelector('.wrap');
  var projectKey = wrap ? wrap.getAttribute('data-project-key') : 'default';
  var projectPath = wrap ? wrap.getAttribute('data-project-path') : '';
  var syncPort = wrap ? wrap.getAttribute('data-sync-port') : '';
  var syncToken = wrap ? wrap.getAttribute('data-sync-token') : '';
  var storagePrefix = 'crepo-' + projectKey + '-';

  // Two-way sync: when you click a task, tell the dashboard app so it can save
  // the new state into brain/next.md (so Claude sees what you've done/approved).
  // Fire-and-forget over localhost; only works while the dashboard is running,
  // and silently no-ops otherwise (your click still saves in this browser).
  var TAGS = { 0: '', 1: '', 2: 'waiting for your OK', 3: 'approved' };
  function syncToApp(task, state) {
    if (!syncPort || !projectPath || !task) return;
    var url = 'http://127.0.0.1:' + syncPort + '/task';
    var body = JSON.stringify({ token: syncToken, project: projectPath, task: task, state: state });
    try {
      if (navigator.sendBeacon && navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' }))) return;
    } catch (e) {}
    try {
      fetch(url, { method: 'POST', mode: 'no-cors', keepalive: true, headers: { 'Content-Type': 'text/plain' }, body: body });
    } catch (e) {}
  }

  // Notes autosave (debounced)
  var notesArea = document.getElementById('notesArea');
  var notesStatus = document.getElementById('notesStatus');
  var notesKey = storagePrefix + 'notes';
  try {
    var saved = localStorage.getItem(notesKey);
    if (saved !== null) notesArea.value = saved;
  } catch (e) {}
  var saveTimer = null;
  notesArea.addEventListener('input', function() {
    notesStatus.textContent = 'Saving...';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(function() {
      try {
        localStorage.setItem(notesKey, notesArea.value);
        var now = new Date();
        notesStatus.textContent = 'Saved ' + now.toLocaleTimeString();
      } catch (e) {
        notesStatus.textContent = 'Could not save (browser storage full?)';
      }
    }, 800);
  });

  // Quad-state check items, keyed by the task's source text (stable across
  // regenerations). 0 = not started, 1 = in progress, 2 = done/awaiting your OK,
  // 3 = approved & closed.
  function hashId(s) {
    var h = 0, i, c;
    for (i = 0; i < s.length; i++) { c = s.charCodeAt(i); h = ((h << 5) - h) + c; h |= 0; }
    return Math.abs(h).toString(36);
  }

  function applyState(li, cb, state) {
    li.setAttribute('data-state', String(state));
    var tag = li.querySelector('.tag');
    if (tag) tag.textContent = TAGS[state] || '';
    // A prevented checkbox click makes the browser revert checked/indeterminate
    // after the handler runs, so set them on the next tick.
    setTimeout(function() {
      cb.checked = (state === 2 || state === 3);
      cb.indeterminate = (state === 1);
    }, 0);
  }

  var items = document.querySelectorAll('ul.checklist li');
  items.forEach(function(li) {
    var cb = li.querySelector('input[type="checkbox"]');
    var label = li.querySelector('label');
    if (!cb || !label) return;
    // data-task = the exact source line text from next.md (used for the storage
    // key AND for telling the app which task to update).
    var task = li.getAttribute('data-task') || label.textContent.trim();
    var key = storagePrefix + 'cb-' + hashId(task);
    // mdState = the state Claude wrote in brain/next.md: [ ]=0, [~]=1,
    // [?]=2 (done, awaiting your OK), [x]=3 (approved/closed). Your clicks are
    // remembered on top; when the file changes (Claude or your own synced click)
    // the file wins.
    var mdState = parseInt(li.getAttribute('data-md-state') || '0', 10) || 0;
    var state = mdState;
    try {
      var raw = localStorage.getItem(key);
      if (raw !== null) {
        var rec;
        if (raw === '0' || raw === '1' || raw === '2' || raw === '3') {
          rec = { u: parseInt(raw, 10), b: mdState };  // migrate old numeric format
        } else {
          try { rec = JSON.parse(raw); } catch (e) { rec = null; }
        }
        if (rec && typeof rec.u === 'number') {
          if (rec.b !== mdState) {
            state = mdState;  // next.md changed since your last click — file wins
            localStorage.setItem(key, JSON.stringify({ u: mdState, b: mdState }));
          } else {
            state = rec.u;
          }
        }
      }
    } catch (e) {}
    applyState(li, cb, state);

    cb.addEventListener('click', function(e) {
      e.preventDefault();
      state = (state + 1) % 4;
      try { localStorage.setItem(key, JSON.stringify({ u: state, b: mdState })); } catch (e) {}
      applyState(li, cb, state);
      syncToApp(task, state);
      updateAllProgress();
    });
  });

  // Collapsible sections: remember which ones you collapsed (the report rebuilds
  // from brain/ each time you open it, so without this your choices would reset).
  document.querySelectorAll('details.card').forEach(function(d) {
    var sum = d.querySelector('summary');
    if (!sum) return;
    var skey = storagePrefix + 'sec-' + hashId(sum.textContent.trim());
    try {
      var sv = localStorage.getItem(skey);
      if (sv === 'closed') d.open = false;
      else if (sv === 'open') d.open = true;
    } catch (e) {}
    d.addEventListener('toggle', function() {
      try { localStorage.setItem(skey, d.open ? 'open' : 'closed'); } catch (e) {}
    });
  });

  // Per-card progress: one bar per card that contains a checklist, counting
  // only the items inside that card.
  var cards = document.querySelectorAll('.card');
  cards.forEach(function(card) {
    if (card.querySelectorAll('ul.checklist li').length === 0) return;
    var body = card.querySelector('.card-body') || card;
    var bar = document.createElement('div');
    bar.className = 'progress';
    bar.innerHTML = '<div class="progress-bar"><div class="progress-fill"></div></div>'
                  + '<span class="progress-text"></span>';
    body.appendChild(bar);
  });

  function updateAllProgress() {
    cards.forEach(function(card) {
      var bar = card.querySelector('.progress');
      if (!bar) return;
      var lis = card.querySelectorAll('ul.checklist li');
      var closed = 0, awaiting = 0, prog = 0;
      lis.forEach(function(li) {
        var s = li.getAttribute('data-state');
        if (s === '3') closed++;
        else if (s === '2') awaiting++;
        else if (s === '1') prog++;
      });
      var total = lis.length;
      var pct = total ? Math.round((closed / total) * 100) : 0;
      bar.querySelector('.progress-fill').style.width = pct + '%';
      var txt = closed + ' / ' + total + ' approved';
      if (awaiting > 0) txt += ' · ' + awaiting + ' waiting your OK';
      if (prog > 0) txt += ' · ' + prog + ' in progress';
      bar.querySelector('.progress-text').textContent = txt;
    });
  }
  updateAllProgress();

  // Documents card: reorder tiles by date (newest) or A–Z when the toggle is clicked.
  (function () {
    var card = document.querySelector('.docs-card');
    if (!card) return;
    var grid = card.querySelector('.links');
    var btns = card.querySelectorAll('.docs-sort button');
    function sortBy(mode) {
      var tiles = Array.prototype.slice.call(grid.querySelectorAll('a'));
      tiles.sort(function (a, b) {
        if (mode === 'name') {
          return (a.getAttribute('data-name') || '').localeCompare(b.getAttribute('data-name') || '');
        }
        return (parseFloat(b.getAttribute('data-mtime')) || 0) - (parseFloat(a.getAttribute('data-mtime')) || 0);
      });
      tiles.forEach(function (t) { grid.appendChild(t); });
    }
    btns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        btns.forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        sortBy(btn.getAttribute('data-sort'));
      });
    });
  })();

  // Light / dark toggle — default dark; remembers your choice across reports.
  (function () {
    var root = document.documentElement;
    var btn = document.getElementById('themeToggle');
    if (!btn) return;
    var tkey = 'crepo-theme';
    function apply(mode) {
      if (mode === 'light') { root.classList.add('light'); btn.textContent = '🌙 Dark'; }
      else { root.classList.remove('light'); btn.textContent = '☀ Light'; }
    }
    var saved = 'dark';
    try { saved = localStorage.getItem(tkey) || 'dark'; } catch (e) {}
    apply(saved);
    btn.addEventListener('click', function () {
      var next = root.classList.contains('light') ? 'dark' : 'light';
      apply(next);
      try { localStorage.setItem(tkey, next); } catch (e) {}
    });
  })();
})();
</script>
</body>
</html>
`;

// Bump this when DEFAULT_STATUS_TEMPLATE gains features every report should get.
// Must match the CMSR-TEMPLATE-VERSION marker embedded in the template.
const STATUS_TEMPLATE_VERSION = 8;

function ensureStatusTemplate() {
  try {
    if (!fs.existsSync(STATUS_TEMPLATE_PATH)) {
      fs.writeFileSync(STATUS_TEMPLATE_PATH, DEFAULT_STATUS_TEMPLATE);
      return;
    }
    // Auto-upgrade an older stock template so existing installs pick up new
    // report features (tri-state checks, per-card progress, etc.). A template
    // with no version marker predates versioning and is treated as stock.
    var current = fs.readFileSync(STATUS_TEMPLATE_PATH, 'utf-8');
    var m = current.match(/CMSR-TEMPLATE-VERSION:\s*(\d+)/);
    var onDisk = m ? parseInt(m[1], 10) : 0;
    if (onDisk < STATUS_TEMPLATE_VERSION) {
      fs.writeFileSync(STATUS_TEMPLATE_PATH, DEFAULT_STATUS_TEMPLATE);
    }
  } catch (e) { /* non-fatal — report gen will surface a read error if any */ }
}

function readStatusTemplate() {
  ensureStatusTemplate();
  return fs.readFileSync(STATUS_TEMPLATE_PATH, 'utf-8');
}

function hasBrainFolder(projectPath) {
  try { return fs.existsSync(path.join(projectPath, 'brain')); }
  catch (e) { return false; }
}

function hasStatusReport(projectPath) {
  try { return fs.existsSync(path.join(projectPath, 'brain', STATUS_REPORT_FILENAME)); }
  catch (e) { return false; }
}

function readBrainFile(projectPath, name) {
  try { return fs.readFileSync(path.join(projectPath, 'brain', name), 'utf-8'); }
  catch (e) { return ''; }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function(c) {
    return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];
  });
}

// Inline markdown: code, bold, italic, links (after HTML escaping)
function inlineMd(s) {
  return escapeHtml(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

// Minimal markdown-to-HTML for brain content. Supports headings, paragraphs,
// bullet lists, ordered lists, and GFM checkboxes. Strips HTML comments first.
function mdToHtml(md, opts) {
  opts = opts || {};
  if (!md) return '<p class="empty">Nothing here yet.</p>';
  md = md.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (!md) return '<p class="empty">Nothing here yet.</p>';

  var lines = md.split(/\r?\n/);
  var out = [];
  var inUl = false, inOl = false, inChecklist = false;
  var para = [];

  function flushPara() {
    if (para.length) { out.push('<p>' + inlineMd(para.join(' ')) + '</p>'); para = []; }
  }
  function closeList() {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
    if (inChecklist) { out.push('</ul>'); inChecklist = false; }
  }

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].replace(/\s+$/, '');
    if (!line.trim()) { flushPara(); closeList(); continue; }

    var h = line.match(/^(#{1,4})\s+(.+)$/);
    if (h) {
      flushPara(); closeList();
      var lvl = Math.min(h[1].length + 2, 6); // brain h1 -> report h3
      out.push('<h' + lvl + '>' + inlineMd(h[2]) + '</h' + lvl + '>');
      continue;
    }

    // Checkbox markers: [ ]=not started, [~]/[/]/[-]=in progress,
    // [?]=done/awaiting your OK, [x]=approved & closed.
    var cb = line.match(/^\s*[-*]\s+\[([ xX~/?-])\]\s+(.+)$/);
    if (cb) {
      flushPara();
      var mark = cb[1];
      var mdState = /[xX]/.test(mark) ? 3 : (mark === '?' ? 2 : (/[~/-]/.test(mark) ? 1 : 0));
      if (opts.checkboxes) {
        if (!inChecklist) { closeList(); out.push('<ul class="checklist">'); inChecklist = true; }
        var id = 'cb' + (out.length + i);
        var checkedAttr = (mdState === 2 || mdState === 3) ? ' checked' : '';
        out.push('<li data-md-state="' + mdState + '" data-task="' + escapeHtml(cb[2]) + '"><input type="checkbox" id="' + id + '"' + checkedAttr + '><label for="' + id + '">' + inlineMd(cb[2]) + '<span class="tag"></span></label></li>');
      } else {
        if (!inUl) { closeList(); out.push('<ul>'); inUl = true; }
        var glyph = mdState === 3 ? '☑' : (mdState === 2 ? '◩' : (mdState === 1 ? '◧' : '☐'));
        out.push('<li class="static-cb">' + glyph + ' ' + inlineMd(cb[2]) + '</li>');
      }
      continue;
    }

    var li = line.match(/^\s*[-*]\s+(.+)$/);
    if (li) {
      flushPara();
      if (!inUl) { closeList(); out.push('<ul>'); inUl = true; }
      out.push('<li>' + inlineMd(li[1]) + '</li>');
      continue;
    }

    var oli = line.match(/^\s*\d+\.\s+(.+)$/);
    if (oli) {
      flushPara();
      if (!inOl) { closeList(); out.push('<ol>'); inOl = true; }
      out.push('<li>' + inlineMd(oli[1]) + '</li>');
      continue;
    }

    closeList();
    para.push(line);
  }
  flushPara();
  closeList();

  if (out.length === 0) return '<p class="empty">Nothing here yet.</p>';
  return out.join('\n');
}

// Take recent entries from changelog (newest first). Robust to either
// append-only (oldest at top) or reverse-chrono (newest at top) conventions —
// if every entry has a date, sort by date desc; otherwise assume append-only.
function recentChangelog(changelogMd, limit) {
  limit = limit || 15;
  var stripped = changelogMd.replace(/<!--[\s\S]*?-->/g, '');
  var lines = stripped.split(/\r?\n/);
  var entries = [];
  var buf = [];
  function isEntryStart(l) {
    return /^\s*[-*]\s/.test(l) || /^\d{4}-\d{2}-\d{2}/.test(l);
  }
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    if (isEntryStart(line)) {
      if (buf.length) entries.push(buf.join('\n'));
      buf = [line];
    } else if (buf.length) {
      if (line.trim()) buf.push(line);
    }
  }
  if (buf.length) entries.push(buf.join('\n'));
  if (entries.length === 0) return stripped.trim();
  function dateOf(e) { var m = e.match(/\d{4}-\d{2}-\d{2}/); return m ? m[0] : null; }
  var allDated = entries.every(function (e) { return dateOf(e); });
  if (allDated) {
    entries.sort(function (a, b) { return dateOf(b).localeCompare(dateOf(a)); });
  } else {
    entries.reverse(); // assume append-only
  }
  return entries.slice(0, limit).join('\n');
}

function extractObjective(stateMd, fallbackSummary, claudeMdPath) {
  var stripped = stateMd.replace(/<!--[\s\S]*?-->/g, '').trim();
  if (stripped) {
    var objMatch = stripped.match(/^##\s+Objective\s*\n+([\s\S]*?)(?=\n##|$)/im);
    if (objMatch) return objMatch[1].trim();
    var lines = stripped.split(/\r?\n/);
    var collected = [];
    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim();
      if (!t) { if (collected.length) break; else continue; }
      if (t.startsWith('#')) continue;
      collected.push(t);
    }
    if (collected.length) return collected.join('\n');
  }
  if (fallbackSummary) return fallbackSummary;
  if (claudeMdPath && fs.existsSync(claudeMdPath)) {
    try {
      var para = extractFirstParagraph(fs.readFileSync(claudeMdPath, 'utf-8'));
      if (para && !isPlaceholderText(para)) return para;
    } catch (e) {}
  }
  return '_No objective set yet. Open `brain/STATE.md` and add a short description, then refresh this report._';
}

// Strip the leading H1 title from a brain file (every brain file has one as metadata)
function stripBrainTitle(md) {
  if (!md) return md;
  return md.replace(/^\s*#\s+[^\n]+\n+/, '');
}

// Parse a brain/links.md body into a grid of link tiles. Each bullet should be
// `- [Name](url) — description` (the dash before the description may be —, –, or
// -, and is optional). Returns '' if no bullet parses, so the caller can fall
// back to plain markdown rendering.
function renderLinkTiles(md) {
  if (!md) return '';
  var body = md.replace(/<!--[\s\S]*?-->/g, '');
  var lines = body.split(/\r?\n/);
  var tiles = [];
  var linkRe = /^[-*]\s*\[([^\]]+)\]\(([^)\s]+)\)\s*(?:[—–-]\s*(.*))?$/;
  for (var i = 0; i < lines.length; i++) {
    var m = lines[i].trim().match(linkRe);
    if (!m) continue;
    var name = m[1].trim();
    var url = m[2].trim();
    var desc = (m[3] || '').trim();
    tiles.push(
      '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener">'
      + '<b>' + escapeHtml(name) + '</b>'
      + (desc ? '<small>' + escapeHtml(desc) + '</small>' : '')
      + '</a>'
    );
  }
  if (!tiles.length) return '';
  return '<div class="links">' + tiles.join('') + '</div>';
}

// Auto-detect notable documents a project creates (decks, HTML pages, PDFs, etc.)
// so the report can surface them as clickable cards. Scans the project root and
// one level of subfolders; skips brain/, build junk, and dotfolders.
function scanDocuments(projectPath) {
  var exts = ['.html', '.htm', '.pdf', '.pptx', '.ppt', '.docx', '.doc', '.xlsx', '.xls', '.csv', '.key', '.pages', '.numbers'];
  var out = [];
  function walk(dir, rel, depth) {
    var entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (e.isDirectory()) {
        if (depth >= 1) continue;
        if (e.name === 'brain' || e.name.charAt(0) === '.' || SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name), rel + e.name + '/', depth + 1);
      } else {
        var ext = path.extname(e.name).toLowerCase();
        if (exts.indexOf(ext) === -1) continue;
        try {
          var st = fs.statSync(path.join(dir, e.name));
          out.push({ name: e.name, rel: rel + e.name, mtime: st.mtimeMs, ext: ext.slice(1) });
        } catch (e2) {}
      }
    }
  }
  walk(projectPath, '', 0);
  return out;
}

// Render discovered documents as a grid of clickable tiles (name + date · type),
// newest first, with a Date / A–Z sort toggle (wired in the report's script).
// Links are relative to the report (which lives in brain/), so '../<path>' points
// back into the project folder.
function renderDocuments(docs) {
  if (!docs.length) return '';
  docs.sort(function (a, b) { return b.mtime - a.mtime; });
  var tiles = docs.map(function (d) {
    var href = '../' + d.rel.split('/').map(encodeURIComponent).join('/');
    var sub = new Date(d.mtime).toISOString().slice(0, 10) + ' · ' + d.ext.toUpperCase();
    return '<a href="' + escapeHtml(href) + '" target="_blank" rel="noopener"'
      + ' data-mtime="' + d.mtime + '" data-name="' + escapeHtml(d.name.toLowerCase()) + '">'
      + '<b>' + escapeHtml(d.name) + '</b><small>' + escapeHtml(sub) + '</small></a>';
  }).join('');
  return '<details class="card links-card docs-card" open>\n'
    + '    <summary>📄 Documents</summary>\n'
    + '    <div class="card-body">\n'
    + '      <div class="docs-sort"><span class="lbl">Sort:</span>'
    + '<button data-sort="date" class="active">Newest</button>'
    + '<button data-sort="name">A–Z</button></div>\n'
    + '      <div class="links">' + tiles + '</div>\n'
    + '    </div>\n  </details>';
}

function buildStatusReportHtml(projectPath, projectName) {
  var brain = {
    state: stripBrainTitle(readBrainFile(projectPath, 'STATE.md')),
    next: stripBrainTitle(readBrainFile(projectPath, 'next.md')),
    changelog: stripBrainTitle(readBrainFile(projectPath, 'changelog.md')),
    decisions: stripBrainTitle(readBrainFile(projectPath, 'decisions.md')),
    links: stripBrainTitle(readBrainFile(projectPath, 'links.md')),
    backlog: stripBrainTitle(readBrainFile(projectPath, 'backlog.md'))
  };
  var summaries = settings.summaries || {};
  var fallbackSummary = summaries[projectPath] ? summaries[projectPath].text : null;
  var claudeMdPath = path.join(projectPath, 'CLAUDE.md');

  var objectiveMd = extractObjective(brain.state, fallbackSummary, claudeMdPath);
  var objectiveHtml = mdToHtml(objectiveMd);
  var doneHtml = mdToHtml(recentChangelog(brain.changelog));
  var nextHtml = mdToHtml(brain.next, { checkboxes: true });
  var decisionsHtml = mdToHtml(brain.decisions);

  // Optional "Links" card pinned at the top — only rendered when brain/links.md
  // has real content (projects building several pages/things keep their URLs
  // there, e.g. 188-AIOS). Each link renders as its own little tile (bold name
  // + description); falls back to a plain list if a line can't be parsed.
  var linksSection = '';
  var linksMd = (brain.links || '').replace(/<!--[\s\S]*?-->/g, '').trim();
  if (linksMd) {
    var linksHtml = renderLinkTiles(brain.links) || mdToHtml(brain.links);
    linksSection = '<details class="card links-card" open>\n    <summary>🔗 Key links</summary>\n    <div class="card-body">'
      + linksHtml + '</div>\n  </details>';
  }

  // Auto-discovered documents (decks, HTML pages, PDFs the project produced),
  // shown as clickable tiles with a Date / A–Z sort. Empty string if none found.
  var documentsSection = renderDocuments(scanDocuments(projectPath));

  // Optional Backlog card (macro / future items) from brain/backlog.md — collapsed
  // by default and kept separate from the actionable "Up next" checklist.
  var backlogSection = '';
  var backlogMd = (brain.backlog || '').replace(/<!--[\s\S]*?-->/g, '').trim();
  if (backlogMd) {
    backlogSection = '<details class="card">\n    <summary>📋 Backlog</summary>\n    <div class="card-body">'
      + mdToHtml(brain.backlog) + '</div>\n  </details>';
  }

  var now = new Date();
  var updatedAt = now.toISOString().slice(0, 10) + ' ' + now.toTimeString().slice(0, 5);
  var projectKey = encodeProjectPath(projectPath);

  var template = readStatusTemplate();
  return template
    .replace(/\{\{projectName\}\}/g, escapeHtml(projectName))
    .replace(/\{\{updatedAt\}\}/g, escapeHtml(updatedAt))
    .replace(/\{\{projectKey\}\}/g, escapeHtml(projectKey))
    .replace(/\{\{projectPath\}\}/g, escapeHtml(projectPath))
    .replace(/\{\{syncPort\}\}/g, escapeHtml(String(syncPort || '')))
    .replace(/\{\{syncToken\}\}/g, escapeHtml(String(syncToken || '')))
    .replace(/\{\{linksSection\}\}/g, linksSection)
    .replace(/\{\{documentsSection\}\}/g, documentsSection)
    .replace(/\{\{backlogSection\}\}/g, backlogSection)
    .replace(/\{\{objective\}\}/g, objectiveHtml)
    .replace(/\{\{done\}\}/g, doneHtml)
    .replace(/\{\{next\}\}/g, nextHtml)
    .replace(/\{\{decisions\}\}/g, decisionsHtml);
}

function writeStatusReport(projectPath, projectName) {
  var brainDir = path.join(projectPath, 'brain');
  if (!fs.existsSync(brainDir)) fs.mkdirSync(brainDir, { recursive: true });
  var html = buildStatusReportHtml(projectPath, projectName);
  var outPath = path.join(brainDir, STATUS_REPORT_FILENAME);
  fs.writeFileSync(outPath, html);
  return outPath;
}

ipcMain.handle('has-status-report', async (event, folderPath) => {
  return hasStatusReport(folderPath);
});

ipcMain.handle('has-brain-folder', async (event, folderPath) => {
  return hasBrainFolder(folderPath);
});

ipcMain.handle('generate-status-report', async (event, folderPath) => {
  if (!hasBrainFolder(folderPath)) {
    return { success: false, reason: 'no-brain' };
  }
  try {
    var projectName = path.basename(folderPath);
    var outPath = writeStatusReport(folderPath, projectName);
    return { success: true, path: outPath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('open-status-report', async (event, folderPath) => {
  var reportPath = path.join(folderPath, 'brain', STATUS_REPORT_FILENAME);
  // Always rebuild from brain/ on open, so the report reflects the latest
  // next.md (including tasks Claude updated) and carries this launch's live sync
  // token. Also self-heals if the file was deleted (e.g. by OneDrive sync).
  if (hasBrainFolder(folderPath)) {
    try {
      writeStatusReport(folderPath, path.basename(folderPath));
    } catch (err) {
      if (!fs.existsSync(reportPath)) return { success: false, error: err.message };
      // else fall through and open whatever's already there
    }
  }
  if (!fs.existsSync(reportPath)) {
    return { success: false, error: 'Report does not exist' };
  }
  shell.openPath(reportPath);
  return { success: true };
});

ipcMain.handle('delete-status-report', async (event, folderPath) => {
  var reportPath = path.join(folderPath, 'brain', STATUS_REPORT_FILENAME);
  try {
    if (fs.existsSync(reportPath)) fs.unlinkSync(reportPath);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('scaffold-brain-for-project', async (event, folderPath) => {
  try {
    var projectName = path.basename(folderPath);
    scaffoldBrain(folderPath, projectName);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('open-status-template', async () => {
  ensureStatusTemplate();
  shell.openPath(STATUS_TEMPLATE_PATH);
  return STATUS_TEMPLATE_PATH;
});

ipcMain.handle('reset-status-template', async () => {
  try {
    fs.writeFileSync(STATUS_TEMPLATE_PATH, DEFAULT_STATUS_TEMPLATE);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ---- Claude plan usage (the %-remaining bars, like Claude's own /usage screen) ----
// Reads the local Claude Code OAuth token and queries the same internal endpoint
// Claude's own apps use. The endpoint is undocumented — if it changes, the widget
// silently hides rather than erroring at the user. Approach credit:
// CodeZeno/Claude-Code-Usage-Monitor (MIT) — reimplemented in Node, not copied.

const CLAUDE_CREDENTIALS_PATH = path.join(HOME, '.claude', '.credentials.json');
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

function getClaudeAccessToken() {
  try {
    let rawStr;
    if (IS_MAC) {
      // On macOS, Claude Code stores its OAuth credentials in the login
      // Keychain, not in ~/.claude/.credentials.json. Read them from there;
      // fall back to the file in case a given install used the file form.
      try {
        rawStr = execFileSync('security',
          ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
          { encoding: 'utf-8' });
      } catch (e) {
        rawStr = fs.readFileSync(CLAUDE_CREDENTIALS_PATH, 'utf-8');
      }
    } else {
      rawStr = fs.readFileSync(CLAUDE_CREDENTIALS_PATH, 'utf-8');
    }
    const raw = JSON.parse(rawStr);
    const oauth = raw.claudeAiOauth || raw;
    if (!oauth || !oauth.accessToken) return null;
    return {
      token: oauth.accessToken,
      expired: !!(oauth.expiresAt && Date.now() > oauth.expiresAt)
    };
  } catch (e) { return null; }
}

ipcMain.handle('get-usage', async () => {
  const cred = getClaudeAccessToken();
  if (!cred) return { success: false, reason: 'no-token' };
  try {
    const raw = await httpsGet(USAGE_URL, {
      'Authorization': 'Bearer ' + cred.token,
      'anthropic-beta': 'oauth-2025-04-20'
    });
    const data = JSON.parse(raw);
    function bucket(b) {
      if (!b || typeof b.utilization !== 'number') return null;
      return {
        pct: Math.max(0, Math.min(100, Math.round(b.utilization))),
        resetsAt: b.resets_at || null
      };
    }
    // Model-scoped weekly limit (e.g. Fable, which gets its own 50% weekly
    // allowance). Newer API responses carry it in a "limits" array as a
    // "weekly_scoped" entry with the model's display name in scope.
    let sevenDayModel = null;
    if (Array.isArray(data.limits)) {
      const scoped = data.limits.find(l => l && l.kind === 'weekly_scoped' && typeof l.percent === 'number');
      if (scoped) {
        sevenDayModel = {
          pct: Math.max(0, Math.min(100, Math.round(scoped.percent))),
          resetsAt: scoped.resets_at || null,
          label: (scoped.scope && scoped.scope.model && scoped.scope.model.display_name) || 'Model'
        };
      }
    }
    const result = {
      success: true,
      fiveHour: bucket(data.five_hour),
      sevenDay: bucket(data.seven_day),
      sevenDayOpus: bucket(data.seven_day_opus),
      sevenDayModel
    };
    if (process.env.USAGE_DEBUG) console.log('[usage] ok keys=' + Object.keys(data).join(',') + ' parsed=' + JSON.stringify(result));
    return result;
  } catch (err) {
    if (process.env.USAGE_DEBUG) console.log('[usage] FAIL ' + (err.message || err) + ' expired=' + cred.expired);
    return { success: false, reason: 'api', error: err.message || String(err), expired: cred.expired };
  }
});

// Refresh interval for the usage bars (seconds; 0 = off). Default 60.
ipcMain.handle('get-usage-refresh-seconds', async () => {
  return (typeof settings.usageRefreshSeconds === 'number') ? settings.usageRefreshSeconds : 60;
});
ipcMain.handle('set-usage-refresh-seconds', async (event, sec) => {
  const s = { ...settings, usageRefreshSeconds: Number(sec) || 0 };
  saveSettings(s);
  return s.usageRefreshSeconds;
});

// ---- Codex + Kimi meters (the same idea as the Claude usage bars) ----
// Codex: reads the Codex CLI's own OAuth token (~/.codex/auth.json, or
// $CODEX_HOME) and asks the endpoint Codex's own /status screen uses. Which
// rate-limit windows exist varies by plan (Keith's Plus returns only a weekly
// window, delivered in primary_window), so windows are classified by their
// LENGTH, never by the primary/secondary slot names. Strictly read-only: we
// never refresh or rewrite Codex's token (a mid-refresh write could corrupt
// its login) — a stale token just means the bars hide until Codex is next run.
// Kimi: reads the Moonshot API key that OpenCode stores in its auth.json and
// asks Moonshot's documented balance endpoint. That's prepaid money rather
// than a time window, so the renderer shows "$ left" instead of a countdown.

const CODEX_HOME_DIR = process.env.CODEX_HOME || path.join(HOME, '.codex');
const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const MOONSHOT_BALANCE_URL = 'https://api.moonshot.ai/v1/users/me/balance';

function getCodexAuth() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(CODEX_HOME_DIR, 'auth.json'), 'utf-8').replace(/^\uFEFF/, ''));
    const t = raw.tokens || {};
    if (!t.access_token) return null;
    return { token: t.access_token, accountId: t.account_id || null };
  } catch (e) { return null; }
}

async function fetchCodexUsage() {
  const auth = getCodexAuth();
  if (!auth) return null;
  const headers = { 'Authorization': 'Bearer ' + auth.token };
  if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId;
  const data = JSON.parse(await httpsGet(CODEX_USAGE_URL, headers));
  const rl = data.rate_limit || {};
  function win(w) {
    if (!w || typeof w.used_percent !== 'number') return null;
    return {
      pct: Math.max(0, Math.min(100, Math.round(w.used_percent))),
      // reset_at is unix SECONDS (verified live 2026-08-17)
      resetsAt: w.reset_at ? new Date(w.reset_at * 1000).toISOString() : null,
      windowMs: (Number(w.limit_window_seconds) || 0) * 1000 || null
    };
  }
  let session = null, week = null;
  for (const w of [win(rl.primary_window), win(rl.secondary_window)]) {
    if (!w) continue;
    if (w.windowMs && w.windowMs < 86400000) { if (!session) session = w; }
    else if (!week) week = w;
  }
  if (!session && !week) return null;
  return { plan: data.plan_type || null, session, week };
}

function getMoonshotKey() {
  // Same candidate locations as openCodeDbPath() — OpenCode's data dir.
  const candidates = [
    process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, 'opencode', 'auth.json') : null,
    path.join(HOME, '.local', 'share', 'opencode', 'auth.json'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'opencode', 'auth.json') : null,
  ];
  for (const p of candidates) {
    if (!p || !fs.existsSync(p)) continue;
    try {
      // Strip a BOM first — a hand-edited auth.json (Notepad) starts with one,
      // and JSON.parse chokes on it. Keith's real file has one.
      const j = JSON.parse(fs.readFileSync(p, 'utf-8').replace(/^\uFEFF/, ''));
      const entry = j.moonshotai || j.moonshot;
      if (entry && entry.key) return String(entry.key);
    } catch (e) { /* unreadable — try the next location */ }
  }
  return null;
}

async function fetchKimiBalance() {
  const key = getMoonshotKey();
  if (!key) return null;
  const data = JSON.parse(await httpsGet(MOONSHOT_BALANCE_URL, { 'Authorization': 'Bearer ' + key }));
  const b = data && data.data;
  if (!b || typeof b.available_balance !== 'number') return null;
  return {
    available: b.available_balance,
    voucher: Number(b.voucher_balance) || 0,
    cash: Number(b.cash_balance) || 0
  };
}

// Kimi Code membership allowance — the same numbers as Kimi's own /usage panel.
// Kimi Code keeps its login in ~/.kimi-code (or $KIMI_CODE_HOME): config.toml
// names the managed provider's base_url (api.kimi.com = China, api.kimi.ai =
// everywhere else) and which credentials/<name>.json holds its OAuth token.
// GET <base_url>/usages → usages.limit_5h / limit_7d / limit_month_total, each
// { used_ratio, reset_time } (endpoint + shape read from kimi-code 2.1.1).
// ⚠ The access token lives only 15 minutes and Kimi renews it while it runs.
// Strictly read-only, like Codex: NEVER refresh it ourselves — a rotated
// refresh token we didn't save would log Kimi out. Expired → { stale: true },
// and the renderer keeps showing the last reading, greyed out.
const KIMI_CODE_HOME_DIR = process.env.KIMI_CODE_HOME || path.join(HOME, '.kimi-code');
function getKimiCodeAuth() {
  let toml;
  try { toml = fs.readFileSync(path.join(KIMI_CODE_HOME_DIR, 'config.toml'), 'utf-8'); } catch (e) { return null; }
  // Minimal TOML read: just the managed provider's table and its .oauth table.
  function table(name) {
    const lines = toml.split(/\r?\n/);
    const start = lines.findIndex(l => l.trim() === `[${name}]`);
    if (start < 0) return {};
    const out = {};
    for (let i = start + 1; i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
      const m = lines[i].match(/^\s*([A-Za-z_]+)\s*=\s*"([^"]*)"/);
      if (m) out[m[1]] = m[2];
    }
    return out;
  }
  const prov = table('providers."managed:kimi-code"');
  const oauth = table('providers."managed:kimi-code".oauth');
  const baseUrl = String(prov.base_url || '').replace(/\/+$/, '');
  if (!/^https:\/\/api\.kimi\.(ai|com)\//.test(baseUrl)) return null;
  const credName = path.basename(String(oauth.key || ''));
  if (!credName || credName.startsWith('.')) return null;
  try {
    const t = JSON.parse(fs.readFileSync(path.join(KIMI_CODE_HOME_DIR, 'credentials', credName + '.json'), 'utf-8').replace(/^﻿/, ''));
    if (!t.access_token) return null;
    const exp = Number(t.expires_at) || 0;
    const expMs = exp > 1e12 ? exp : exp * 1000;
    return { baseUrl, token: t.access_token, expired: expMs > 0 && expMs < Date.now() + 30000 };
  } catch (e) { return null; }
}

async function fetchKimiCodeUsage() {
  const auth = getKimiCodeAuth();
  if (!auth) return null;
  if (auth.expired) return { stale: true };
  const data = JSON.parse(await httpsGet(auth.baseUrl + '/usages', { 'Authorization': 'Bearer ' + auth.token }));
  const u = (data && data.usages) || {};
  function win(w, windowMs) {
    if (!w || w.used_ratio == null) return null;
    const r = Number(w.used_ratio);
    if (!Number.isFinite(r)) return null;
    return {
      pct: Math.max(0, Math.min(100, Math.round(r <= 1 ? r * 100 : r))),
      resetsAt: w.reset_time || null,
      windowMs
    };
  }
  const session = win(u.limit_5h, 5 * 3600000);
  const week = win(u.limit_7d, 7 * 86400000);
  const month = win(u.limit_month_total, 30 * 86400000);
  if (!session && !week && !month) return null;
  return { session, week, month, at: new Date().toISOString() };
}

ipcMain.handle('get-other-usage', async () => {
  const [codex, kimi, kimiCode] = await Promise.all([
    fetchCodexUsage().catch(() => null),
    fetchKimiBalance().catch(() => null),
    fetchKimiCodeUsage().catch(() => null)
  ]);
  return { codex, kimi, kimiCode };
});

// ---- 💸 Spend tracker ----
// Scans every Claude Code session log in ~/.claude/projects, prices the token
// usage at standard API rates, and merges per-day totals into a history file
// so the data survives Claude Code's ~30-day log cleanup.
// The scan/pricing/dedup/merge logic is lifted from the standalone
// spend-tracker (spend-tracker/update-spend.js), which is verified against
// real logs — keep the two in sync if either changes.

const SPEND_PROJECTS_DIR = path.join(HOME, '.claude', 'projects');
// When the standalone spend-tracker exists (Keith's machine), its
// spend-history.json is the single source of truth: both writers use the same
// merge rule (per day, keep whichever total is higher), so the dashboard and
// the standalone spend-report.html never disagree. On machines without it,
// history lives in a per-user file next to the app settings.
const SPEND_TRACKER_DIR = path.join(HOME, 'OneDrive', 'claude', 'claude-manager', 'spend-tracker');
function spendHistoryPath() {
  if (fs.existsSync(SPEND_TRACKER_DIR)) return path.join(SPEND_TRACKER_DIR, 'spend-history.json');
  return path.join(HOME, '.claude-manager-spend-history.json');
}
function spendReportPath() {
  const p = path.join(SPEND_TRACKER_DIR, 'spend-report.html');
  return fs.existsSync(p) ? p : null;
}

// $ per million tokens: [input, cacheWrite5m, cacheWrite1h, cacheRead, output]
// Source: platform.claude.com/docs/en/about-claude/pricing (fetched 2026-07-10)
const SPEND_PRICE_RULES = [
  { match: /fable|mythos/, rates: [10, 12.5, 20, 1, 50] },
  { match: /opus-4-[5678]/, rates: [5, 6.25, 10, 0.5, 25] },
  { match: /opus/, rates: [15, 18.75, 30, 1.5, 75] },
  { match: /sonnet-5/, rates: null }, // intro pricing through 2026-08-31, handled below
  { match: /sonnet/, rates: [3, 3.75, 6, 0.3, 15] },
  { match: /haiku-4-5/, rates: [1, 1.25, 2, 0.1, 5] },
  { match: /haiku-3-5/, rates: [0.8, 1, 1.6, 0.08, 4] },
  { match: /haiku/, rates: [0.25, 0.3125, 0.5, 0.03, 1.25] },
];
const SPEND_SONNET5_INTRO = [2, 2.5, 4, 0.2, 10];
const SPEND_SONNET5_STD = [3, 3.75, 6, 0.3, 15];
const SPEND_DEFAULT_RATES = [5, 6.25, 10, 0.5, 25]; // unknown model -> opus-tier estimate

function spendRatesFor(model, date) {
  for (const rule of SPEND_PRICE_RULES) {
    if (rule.match.test(model)) {
      if (rule.rates) return rule.rates;
      return date <= '2026-08-31' ? SPEND_SONNET5_INTRO : SPEND_SONNET5_STD;
    }
  }
  return SPEND_DEFAULT_RATES;
}

function spendLocalDate(ts) {
  const d = new Date(ts);
  if (isNaN(d)) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Turn an encoded log-folder name ("C--Users-keith-OneDrive-claude-188-salon")
// into a readable project name. Prefixes are derived from THIS machine's home
// folder (the original spend-tracker hardcoded Keith's), so it works for
// friends too.
const SPEND_PREFIXES = [
  encodeProjectPath(path.join(HOME, 'OneDrive', 'claude') + path.sep),
  encodeProjectPath(path.join(HOME, 'OneDrive') + path.sep),
  encodeProjectPath(HOME + path.sep),
  encodeProjectPath(path.parse(HOME).root),
];
function spendPrettyProject(folder) {
  let n = folder;
  for (const pre of SPEND_PREFIXES) {
    if (pre && n.startsWith(pre)) { n = n.slice(pre.length); break; }
  }
  n = n.replace(/---/g, ' - ').replace(/-/g, ' ').trim();
  return n || folder;
}

function spendWalkJsonl(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) spendWalkJsonl(full, out);
    else if (e.name.endsWith('.jsonl')) out.push(full);
  }
}

// each day keeps totals plus "cells": cost/token breakdown per project|model pair,
// so the UI can filter by project and by model
function spendNewDay() { return { total: 0, in: 0, out: 0, cr: 0, cw: 0, msgs: 0, cells: {} }; }
function spendAddCell(day, project, model, cost, inTok, outTok, cr, cw) {
  const key = project + '|' + model;
  const c = day.cells[key] || (day.cells[key] = [0, 0, 0, 0, 0, 0]); // [cost,in,out,cr,cw,msgs]
  c[0] = Math.round((c[0] + cost) * 1e6) / 1e6;
  c[1] += inTok; c[2] += outTok; c[3] += cr; c[4] += cw; c[5] += 1;
}

const SPEND_LOG_CACHE_PATH = path.join(HOME, '.claude-manager-spend-logcache.json');

async function scanSpendDays() {
  const days = {};
  const seen = new Set();
  let oldCache = {};
  try { oldCache = JSON.parse(fs.readFileSync(SPEND_LOG_CACHE_PATH, 'utf8')).files || {}; } catch { /* first run */ }
  const newCache = {};
  let cacheChanged = false;
  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(SPEND_PROJECTS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (err) {
    return days; // no logs at all — history file (if any) still renders
  }
  for (const dirName of projectDirs) {
    const projName = spendPrettyProject(dirName);
    const files = [];
    spendWalkJsonl(path.join(SPEND_PROJECTS_DIR, dirName), files);
    for (const file of files) {
      // Session logs only ever grow, and finished ones never change, so each
      // file's parsed records are cached by size + mtime. Only new/changed
      // files are re-read — that is what keeps launch fast (the logs total GBs).
      let st;
      try { st = await fs.promises.stat(file); } catch { continue; }
      let ent = oldCache[file];
      if (!ent || ent.size !== st.size || ent.mtime !== st.mtimeMs) {
        let text;
        try { text = await fs.promises.readFile(file, 'utf8'); } catch { continue; }
        const recs = [];
        for (const line of text.split('\n')) {
          // cheap pre-filter before JSON.parse
          if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
          let e;
          try { e = JSON.parse(line); } catch { continue; }
          if (e.type !== 'assistant' || !e.message || !e.message.usage) continue;
          if (e.isApiErrorMessage) continue;
          const m = e.message;
          const model = m.model || '';
          if (!model || model === '<synthetic>') continue;
          const key = (m.id || e.uuid || '') + '|' + (e.requestId || '');
          const date = spendLocalDate(e.timestamp);
          if (!date) continue;
          const u = m.usage;
          let w5 = 0, w1h = 0;
          if (u.cache_creation) {
            w5 = u.cache_creation.ephemeral_5m_input_tokens || 0;
            w1h = u.cache_creation.ephemeral_1h_input_tokens || 0;
          } else {
            w5 = u.cache_creation_input_tokens || 0;
          }
          recs.push([key, date, model, u.input_tokens || 0, u.output_tokens || 0,
            u.cache_read_input_tokens || 0, w5, w1h]);
        }
        ent = { size: st.size, mtime: st.mtimeMs, recs };
        cacheChanged = true;
        await new Promise((resolve) => setImmediate(resolve));
      }
      newCache[file] = ent;
      for (const [key, date, model, inTok, outTok, cr, w5, w1h] of ent.recs) {
        if (key !== '|') { if (seen.has(key)) continue; seen.add(key); }
        const r = spendRatesFor(model, date);
        const cost = (inTok * r[0] + w5 * r[1] + w1h * r[2] + cr * r[3] + outTok * r[4]) / 1e6;

        const d = days[date] || (days[date] = spendNewDay());
        d.total = Math.round((d.total + cost) * 1e6) / 1e6;
        d.in += inTok; d.out += outTok; d.cr += cr; d.cw += w5 + w1h; d.msgs += 1;
        spendAddCell(d, projName, model.replace(/^claude-/, ''), cost, inTok, outTok, cr, w5 + w1h);
      }
    }
    // let the event loop breathe between projects so the app stays responsive
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (cacheChanged || Object.keys(newCache).length !== Object.keys(oldCache).length) {
    try { await fs.promises.writeFile(SPEND_LOG_CACHE_PATH, JSON.stringify({ version: 1, files: newCache })); } catch { /* cache is optional */ }
  }
  return days;
}

// merge with saved history (per whole day: keep whichever total is higher,
// so history survives Claude Code deleting old session logs)
function mergeSpendHistory(days) {
  const file = spendHistoryPath();
  let history = { version: 2, days: {} };
  try { history = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* first run */ }
  const merged = {};
  const allDates = new Set([...Object.keys(days), ...Object.keys(history.days || {})]);
  for (const date of allDates) {
    const scanned = days[date];
    const stored = (history.days || {})[date];
    // prefer scanned unless the stored (v2, has cells) day total is higher (= logs were cleaned up)
    if (scanned && stored) merged[date] = (!stored.cells || scanned.total >= stored.total) ? scanned : stored;
    else merged[date] = scanned || stored;
  }
  const updated = new Date().toISOString();
  try {
    fs.writeFileSync(file, JSON.stringify({ version: 2, updated, days: merged }, null, 1));
  } catch (err) {
    // read-only disk / sync conflict: still return the merged data for display
  }
  return { updated, days: merged };
}

// ---- Other AIs: spend recorded by OpenCode itself ----
// OpenCode keeps a per-session record (model, folder, cost, tokens) in its own
// SQLite database, so paid non-Claude models (Kimi via Moonshot, etc.) can be
// folded into the same Spend view. We read it strictly READ-ONLY and never
// write to it. Its `cost` column is OpenCode's own figure, computed from the
// provider's real prices — verified against Moonshot's billing page 2026-08-02.
//
// Deliberately NOT persisted into spend-history.json: that file is shared with
// the standalone spend-tracker, which only knows about Claude and would then
// report day totals its own tables can't account for. OpenCode's database keeps
// every session indefinitely, so it needs no history file of its own — it is
// re-read on each scan and folded in for display only.
function openCodeDbPath() {
  const candidates = [
    process.env.XDG_DATA_HOME ? path.join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db') : null,
    path.join(HOME, '.local', 'share', 'opencode', 'opencode.db'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'opencode', 'opencode.db') : null,
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

// "moonshotai" reads like a package name in a table of model names.
const OPENCODE_PROVIDER_NAMES = {
  moonshotai: 'Moonshot', openrouter: 'OpenRouter', opencode: 'OpenCode',
  nvidia: 'NVIDIA', ollama: 'Ollama', anthropic: 'Anthropic',
  openai: 'OpenAI', google: 'Google', deepseek: 'DeepSeek', groq: 'Groq',
};
// session.model is JSON: {"id":"kimi-k3","providerID":"moonshotai","variant":"default"}
function openCodeModelLabel(raw) {
  let id = String(raw || ''), provider = '';
  try {
    const m = JSON.parse(raw);
    if (m && m.id) { id = String(m.id); provider = String(m.providerID || ''); }
  } catch { /* older rows may store a bare string */ }
  id = id.replace(/^[^/]+\//, ''); // "moonshotai/kimi-k2.6" -> "kimi-k2.6"
  if (!provider) return id;
  return id + ' (' + (OPENCODE_PROVIDER_NAMES[provider] || provider) + ')';
}

function scanOpenCodeSpend() {
  const days = {};
  const dbPath = openCodeDbPath();
  if (!dbPath) return days;
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { return days; } // older Node/Electron
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    // Only sessions that actually cost money. Free/local runs (Ollama, free
    // tiers) would otherwise add $0 rows to a section that is about spend.
    const rows = db.prepare(
      'select id, model, directory, cost, tokens_input, tokens_output,' +
      ' tokens_cache_read, tokens_cache_write, time_created' +
      ' from session where cost > 0'
    ).all();
    if (!rows.length) return days;
    const msgCounts = {};
    try {
      for (const r of db.prepare('select session_id, count(*) n from message group by session_id').all()) {
        msgCounts[r.session_id] = Number(r.n) || 0;
      }
    } catch { /* message table shape changed — fall back to 1 per session */ }

    for (const r of rows) {
      // time_created is epoch milliseconds; a session that ran past midnight is
      // attributed to the day it started.
      const date = spendLocalDate(Number(r.time_created));
      if (!date) continue;
      const cost = Number(r.cost) || 0;
      const inTok = Number(r.tokens_input) || 0;
      const outTok = Number(r.tokens_output) || 0;
      const cr = Number(r.tokens_cache_read) || 0;
      const cw = Number(r.tokens_cache_write) || 0;
      // Run the folder through the SAME encode+prettify pipeline as Claude's log
      // folders so both sources land on one row per project rather than two.
      const project = r.directory
        ? spendPrettyProject(encodeProjectPath(String(r.directory)))
        : 'unknown';
      const d = days[date] || (days[date] = spendNewDay());
      const msgs = msgCounts[r.id] || 1;
      d.total = Math.round((d.total + cost) * 1e6) / 1e6;
      d.in += inTok; d.out += outTok; d.cr += cr; d.cw += cw; d.msgs += msgs;
      const label = openCodeModelLabel(r.model);
      spendAddCell(d, project, label, cost, inTok, outTok, cr, cw);
      // spendAddCell counts one message per call; this row stands for `msgs` of them
      d.cells[project + '|' + label][5] += msgs - 1;
    }
  } catch {
    return {}; // locked, corrupt, or schema moved on — Claude spend still shows
  } finally {
    if (db) { try { db.close(); } catch { /* already closed */ } }
  }
  return days;
}

// Add OpenCode's days on top of the (already saved) Claude history, cloning as
// we go so the persisted objects are never mutated — folding twice would
// otherwise double-count.
function foldOtherAiSpend(data) {
  let other = {};
  try { other = scanOpenCodeSpend(); } catch { other = {}; }
  const dates = Object.keys(other);
  if (!dates.length) return data;
  const days = Object.assign({}, data.days);
  for (const date of dates) {
    const od = other[date];
    const base = days[date];
    const d = base
      ? Object.assign({}, base, { cells: Object.assign({}, base.cells || {}) })
      : spendNewDay();
    d.total = Math.round((d.total + od.total) * 1e6) / 1e6;
    d.in += od.in; d.out += od.out; d.cr += od.cr; d.cw += od.cw; d.msgs += od.msgs;
    for (const [key, v] of Object.entries(od.cells)) {
      const c = d.cells[key] ? d.cells[key].slice() : [0, 0, 0, 0, 0, 0];
      for (let i = 0; i < 6; i++) c[i] += v[i];
      c[0] = Math.round(c[0] * 1e6) / 1e6;
      d.cells[key] = c;
    }
    days[date] = d;
  }
  return { updated: data.updated, days };
}

let spendCache = null;       // last { updated, days }
let spendScanPromise = null; // in-flight scan, so launch + a click don't double-scan

function refreshSpendData() {
  if (spendScanPromise) return spendScanPromise;
  spendScanPromise = (async () => {
    const days = await scanSpendDays();
    // history is written Claude-only, THEN other AIs are folded in for display
    spendCache = foldOtherAiSpend(mergeSpendHistory(days));
    return spendCache;
  })().finally(() => { spendScanPromise = null; });
  return spendScanPromise;
}

ipcMain.handle('get-spend-data', async (event, force) => {
  try {
    const data = (spendCache && !force) ? spendCache : await refreshSpendData();
    return { success: true, updated: data.updated, days: data.days, reportAvailable: !!spendReportPath() };
  } catch (err) {
    return { success: false, error: err.message || String(err) };
  }
});

ipcMain.handle('open-spend-report', async () => {
  const p = spendReportPath();
  if (!p) return { success: false, error: 'No standalone report on this machine' };
  shell.openPath(p);
  return { success: true };
});

// ---- Check for updates (via GitHub Releases API) ----
// Queries the public GitHub Releases API for the latest tagged release.
// Returns { current, latest, isUpdate, notes, downloadUrl, downloadSize }.

function httpsGet(url, extraHeaders) {
  return new Promise((resolve, reject) => {
    var headers = Object.assign({
      'User-Agent': 'ClaudeProjectDashboard/' + APP_VERSION,
      'Accept': 'application/json'
    }, extraHeaders || {});
    function follow(u, depth) {
      if (depth > 5) { reject(new Error('Too many redirects')); return; }
      var req = https.get(u, { timeout: 15000, headers: headers }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          follow(res.headers.location, depth + 1);
          return;
        }
        if (res.statusCode !== 200) { reject(new Error('HTTP ' + res.statusCode)); return; }
        var data = '';
        res.on('data', (c) => data += c);
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(new Error('Request timed out')); });
    }
    follow(url, 0);
  });
}

// Compare two semver-ish strings (a > b → 1, a < b → -1, equal → 0).
function compareVersions(a, b) {
  function clean(s) { return String(s || '0').replace(/^v/, ''); }
  var pa = clean(a).split('.').map(n => parseInt(n, 10) || 0);
  var pb = clean(b).split('.').map(n => parseInt(n, 10) || 0);
  for (var i = 0; i < 3; i++) {
    var x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

ipcMain.handle('check-for-updates', async () => {
  try {
    var raw = await httpsGet(RELEASES_API);
    var releases = JSON.parse(raw);
    if (!Array.isArray(releases) || releases.length === 0) {
      return { success: true, current: APP_VERSION, latest: APP_VERSION, isUpdate: false, intermediateReleases: [] };
    }
    // Filter out drafts/prereleases, ignore tags without a version-like name
    releases = releases.filter(r => !r.draft && !r.prerelease && /\d+\.\d+/.test(r.tag_name || r.name || ''));
    // Sort newest first by version (in case GitHub returns out of order)
    releases.sort((a, b) => compareVersions((b.tag_name || b.name), (a.tag_name || a.name)));
    var latest = releases[0];
    var latestVersion = (latest.tag_name || latest.name || '').replace(/^v/, '');
    // Pick the installer asset for the running OS: .dmg on macOS, Setup .exe on
    // Windows. (When no matching asset exists — e.g. a release with only a
    // Windows build — downloadUrl stays empty and the UI offers "View on
    // GitHub" instead of an in-app install.)
    var assetRx = IS_MAC ? /\.dmg$/i : /\.exe$/i;
    var asset = (latest.assets || []).find(a => assetRx.test(a.name) && (IS_MAC || /setup/i.test(a.name)));
    if (!asset) asset = (latest.assets || []).find(a => assetRx.test(a.name));
    var cmp = compareVersions(latestVersion, APP_VERSION);

    // Collect notes for every release newer than the user's current version.
    // This gives the user a complete delta when they're multiple versions behind.
    var intermediates = releases
      .filter(r => compareVersions((r.tag_name || r.name), APP_VERSION) > 0)
      .map(r => ({
        version: (r.tag_name || r.name || '').replace(/^v/, ''),
        releasedAt: r.published_at ? r.published_at.slice(0, 10) : null,
        notes: r.body || '',
        url: r.html_url || ''
      }));

    return {
      success: true,
      current: APP_VERSION,
      latest: latestVersion,
      isUpdate: cmp > 0,
      releasedAt: latest.published_at ? latest.published_at.slice(0, 10) : null,
      notes: latest.body || '',
      downloadUrl: asset ? asset.browser_download_url : '',
      downloadSize: asset ? asset.size : 0,
      releaseUrl: latest.html_url || '',
      intermediateReleases: intermediates
    };
  } catch (err) {
    return {
      success: false,
      current: APP_VERSION,
      error: err.message || String(err)
    };
  }
});

// ---- Download and install an update ----
// Streams the installer .exe to a temp file with progress events, then
// spawns it (detached) and quits the app so the installer can replace files.

ipcMain.handle('download-and-install-update', async (event, downloadUrl, version) => {
  // macOS can't silently self-install (you can't exec a .dmg). Open the
  // download / release page in the browser so the user installs by dragging
  // the app to Applications; never spawn a downloaded file as an executable.
  if (IS_MAC) {
    const url = downloadUrl || `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
    try { shell.openExternal(url); } catch (e) {}
    return { success: true, opened: true };
  }
  if (!downloadUrl) return { success: false, error: 'No download URL provided' };
  var os = require('os');
  var safeVersion = String(version || 'latest').replace(/[^a-zA-Z0-9.\-]/g, '_');
  var tmpPath = path.join(os.tmpdir(), 'claude-project-dashboard-' + safeVersion + '-Setup.exe');

  return new Promise((resolve) => {
    function follow(url, depth) {
      if (depth > 5) { resolve({ success: false, error: 'Too many redirects' }); return; }
      https.get(url, {
        timeout: 60000,
        headers: { 'User-Agent': 'ClaudeProjectDashboard/' + APP_VERSION }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          follow(res.headers.location, depth + 1);
          return;
        }
        if (res.statusCode !== 200) {
          resolve({ success: false, error: 'HTTP ' + res.statusCode });
          return;
        }
        var total = parseInt(res.headers['content-length'] || '0', 10);
        var got = 0;
        var lastReport = 0;
        var file = fs.createWriteStream(tmpPath);
        res.on('data', (chunk) => {
          got += chunk.length;
          var now = Date.now();
          if (total > 0 && now - lastReport > 200) {
            lastReport = now;
            try { event.sender.send('update-download-progress', { got: got, total: total, pct: Math.round(got / total * 100) }); } catch (e) {}
          }
        });
        res.pipe(file);
        file.on('finish', () => {
          file.close(() => {
            try { event.sender.send('update-download-progress', { got: got, total: total || got, pct: 100 }); } catch (e) {}
            // Spawn installer detached, then quit. NSIS one-click installer will
            // close the existing app instance (it's gone by then) and auto-launch
            // the new version after install (runAfterFinish default).
            try {
              var child = spawn(tmpPath, [], { detached: true, stdio: 'ignore' });
              child.unref();
              setTimeout(() => { app.quit(); }, 600);
              resolve({ success: true, installerPath: tmpPath });
            } catch (err) {
              resolve({ success: false, error: 'Could not launch installer: ' + err.message, installerPath: tmpPath });
            }
          });
        });
        file.on('error', (err) => {
          resolve({ success: false, error: err.message });
        });
      }).on('error', (err) => {
        resolve({ success: false, error: err.message });
      });
    }
    follow(downloadUrl, 0);
  });
});

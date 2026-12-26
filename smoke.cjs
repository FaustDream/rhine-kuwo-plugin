'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const WORKER = 'C:/Users/Lynn/AppData/Local/Programs/RhineMusicDatabase/resources/MusicBridge/worker.cjs';
const BUNDLED_NODE = 'C:/Users/Lynn/AppData/Local/Programs/RhineMusicDatabase/resources/MusicBridge/node.exe';
const MODELS = 'C:/Users/Lynn/AppData/Local/Programs/RhineMusicDatabase/resources/MusicBridge/plugins/sdk/models.cjs';
const { normalizePluginResult, assertValid, sanitizeError } = require(MODELS);
const ROOT = __dirname;
const PKG_DIR = path.join(ROOT, '.plugins-root');
fs.rmSync(PKG_DIR, { recursive: true, force: true });
const staged = path.join(ROOT, '.validate-staged');
fs.mkdirSync(path.join(PKG_DIR, 'kuwo'), { recursive: true });
for (const name of fs.readdirSync(staged)) {
  fs.copyFileSync(path.join(staged, name), path.join(PKG_DIR, 'kuwo', name));
}

const child = spawn(BUNDLED_NODE, [WORKER], {
  env: { ...process.env, RHINE_CLIENT_VERSION: '2.1.0', RHINE_PLATFORM: 'windows', RHINE_USER_PLUGINS: PKG_DIR },
  stdio: ['pipe', 'pipe', 'pipe'],
});
let buf = '';
const pending = new Map();
child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p(msg); }
  }
});
child.stderr.on('data', (chunk) => process.stderr.write('[worker stderr] ' + chunk.toString('utf8')));

let seq = 0;
function call(route, args) {
  return new Promise((resolve, reject) => {
    const id = String(++seq);
    const timer = setTimeout(() => reject(new Error('TIMEOUT ' + route)), 25000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ id, route, params: { args }, cookies: {} }) + '\n');
  });
}

function brief(label, msg, op) {
  if (msg.error) {
    console.log(label, 'ERROR', JSON.stringify(sanitizeError(msg.error)));
    return false;
  }
  const body = msg.body && typeof msg.body === 'object' && 'value' in msg.body
    ? msg.body.value
    : (msg.body !== undefined ? msg.body : msg.result);
  try {
    const normalized = op === 'account' && body === null ? null : normalizePluginResult(op, body);
    assertValid(op, normalized);
    let summary = '';
    if (Array.isArray(normalized)) summary = 'tuple len=' + normalized.length + ' first=' + JSON.stringify(normalized[0]?.title || normalized[0]?.key) + ' tracks=' + (normalized[1]?.length ?? 0);
    else if (normalized && Array.isArray(normalized.items)) summary = 'items=' + normalized.items.length + ' rawCount=' + normalized.rawCount + ' total=' + normalized.total + ' more=' + normalized.more + ' first=' + JSON.stringify(normalized.items[0]?.title || normalized.items[0]?.key);
    else if (Array.isArray(normalized)) summary = 'array len=' + normalized.length;
    else summary = JSON.stringify(normalized).slice(0, 240);
    console.log(label, 'OK', summary);
    return true;
  } catch (e) {
    console.log(label, 'MODEL FAIL', e.message, JSON.stringify(body).slice(0, 400));
    return false;
  }
}

(async () => {
  const r1 = await call('/native/kuwo/search', ['周杰伦', 'song', 0]);
  brief('search song', r1, 'search');
  const first = r1.body?.items?.[0];
  const rid = first?.id || '228908';

  brief('search song p2', await call('/native/kuwo/search', ['周杰伦', 'song', 30]), 'search');
  brief('search album', await call('/native/kuwo/search', ['周杰伦', 'album', 0]), 'search');
  brief('search artist', await call('/native/kuwo/search', ['周杰伦', 'artist', 0]), 'search');
  brief('search playlist', await call('/native/kuwo/search', ['周杰伦', 'playlist', 0]), 'search');
  brief('suggest', await call('/native/kuwo/suggest', ['周杰伦']), 'suggest');
  brief('songs', await call('/native/kuwo/songs', [[rid, '228908']]), 'songs');
  brief('detail song', await call('/native/kuwo/detail', [{ provider: 'kuwo', kind: 'song', id: rid }]), 'detail');
  brief('detail album', await call('/native/kuwo/detail', [{ provider: 'kuwo', kind: 'album', id: '1293' }]), 'detail');
  brief('detail playlist', await call('/native/kuwo/detail', [{ provider: 'kuwo', kind: 'playlist', id: '2867496601' }]), 'detail');
  brief('detail artist', await call('/native/kuwo/detail', [{ provider: 'kuwo', kind: 'artist', id: '336' }]), 'detail');
  brief('trackPage artist', await call('/native/kuwo/trackPage', [{ provider: 'kuwo', kind: 'artist', id: '336' }, 0]), 'trackPage');
  brief('artistAlbums', await call('/native/kuwo/artistAlbums', ['336', 0]), 'artistAlbums');
  brief('playback hq', await call('/native/kuwo/playback', [first || { id: rid }, 'hq', false]), 'playback');
  brief('playback hires', await call('/native/kuwo/playback', [first || { id: rid }, 'hires', false]), 'playback');
  brief('lyrics', await call('/native/kuwo/lyrics', [first || { id: rid }]), 'lyrics');
  brief('categories', await call('/native/kuwo/categories', []), 'categories');
  brief('discover charts', await call('/native/kuwo/discover', ['charts', 0, '16']), 'discover');
  const qr = await call('/native/kuwo/loginBegin', ['qr']);
  const qrVal = qr.body?.value || {};
  console.log('loginBegin', qrVal.qrImage ? 'OK data:image/jpeg;base64 ' + qrVal.qrImage.length + ' chars, token=' + qrVal.token?.slice(0, 8) + '...' : 'FAIL', JSON.stringify(qr).slice(0, 200));
  if (qrVal.token) {
    const poll = await call('/native/kuwo/loginPoll', [qrVal.token]);
    console.log('loginPoll', JSON.stringify(poll.body?.value || poll.body));
    const cancel = await call('/native/kuwo/loginCancel', [qrVal.token]);
    console.log('loginCancel', JSON.stringify(cancel.body?.value || cancel.body));
  }
  brief('account guest', await call('/native/kuwo/account', []), 'account');
  for (const op of ['userPlaylists', 'likedSongs', 'likedIDs', 'likedState']) {
    const args = op === 'likedState' ? [['228908']] : (op === 'userPlaylists' || op === 'likedIDs') ? [undefined] : [0];
    const r = await call('/native/kuwo/' + op, args);
    console.log(op, 'guest status code=' + r.body?.code, 'message=' + r.body?.message, '(no 400 provider.unsupported = OK)');
  }
  const lo = await call('/native/kuwo/logout', []);
  console.log('logout', JSON.stringify(lo.body));
  const songRef = { provider: 'kuwo', kind: 'song', id: '228908', title: '晴天' };
  const mvV = await call('/native/kuwo/mvVersions', [songRef]);
  const versions = mvV.body?.value?.versions || [];
  assertValid('mvVersions', mvV.body?.value);
  console.log('mvVersions', 'OK versions=' + JSON.stringify(versions));
  const mvU = await call('/native/kuwo/mv', [versions.length ? { ...songRef, videoID: versions[0].id } : songRef]);
  const mvVal = mvU.body?.value;
  console.log('mv', mvVal && /^https?:\/\//.test(mvVal.url) ? 'OK ' + JSON.stringify(mvVal) : 'FAIL ' + JSON.stringify(mvU.body));
  const noMv = await call('/native/kuwo/mv', [{ provider: 'kuwo', kind: 'song', id: '1', title: '无 MV' }]);
  console.log('mv no-assoc', JSON.stringify(noMv.body));
  child.kill();
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); child.kill(); process.exit(1); });

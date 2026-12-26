const { spawn } = require('node:child_process');
const path = require('node:path');
const ROOT = __dirname;
const WORKER = 'C:/Users/Lynn/AppData/Local/Programs/RhineMusicDatabase/resources/MusicBridge/worker.cjs';
const { assertValid, normalizePluginResult } = require('C:/Users/Lynn/AppData/Local/Programs/RhineMusicDatabase/resources/MusicBridge/plugins/sdk/models.cjs');

const fs = require('node:fs');
const STAGE = path.join(ROOT, '.plugins-root');
const SRC = path.join(ROOT, '.validate-staged');
fs.rmSync(STAGE, { recursive: true, force: true });
fs.mkdirSync(path.join(STAGE, 'kuwo'), { recursive: true });
for (const f of fs.readdirSync(SRC)) fs.copyFileSync(path.join(SRC, f), path.join(STAGE, 'kuwo', f));

function startWorker() {
  const proc = spawn(process.execPath, [WORKER], {
    env: { ...process.env, RHINE_CLIENT_VERSION: '2.1.0', RHINE_PLATFORM: 'windows', RHINE_USER_PLUGINS: STAGE },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const pending = new Map();
  let seq = 1;
  proc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const cb = pending.get(msg.id);
      if (cb) { pending.delete(msg.id); cb(msg); }
    }
  });
  return {
    call(route, args) {
      const id = seq++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        proc.stdin.write(JSON.stringify({ id, route, params: { args } }) + '\n');
        setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve({ body: { code: 504, message: 'timeout' } }); } }, 15000);
      });
    },
    close() { proc.kill(); },
  };
}

(async () => {
  const w = startWorker();
  const rows = [];
  const check = async (label, route, args, op) => {
    const r = await w.call('/native/kuwo/' + route, args);
    let ok = r.body?.code === 200;
    let detail = '';
    if (ok && op) {
      try {
        const v = normalizePluginResult(op, r.body.value);
        assertValid(op, v);
        detail = Array.isArray(v) ? 'array ' + v.length : (v?.items ? 'items=' + v.items.length + ' total=' + v.total + ' more=' + v.more : 'ok');
      } catch (e) { ok = false; detail = 'MODEL FAIL: ' + e.message; }
    } else if (!ok) detail = 'code=' + r.body?.code + ' ' + r.body?.message;
    else detail = JSON.stringify(r.body?.value).slice(0, 80);
    rows.push([label, ok ? 'PASS' : 'FAIL', detail]);
    return r.body?.value;
  };

  for (const kw of ['周杰伦', '晴天', '林俊杰', '陈奕迅', '不存在的歌曲xyzzy123']) {
    for (const kind of ['song', 'album', 'artist', 'playlist']) {
      await check('search ' + kind + ' "' + kw + '"', 'search', [kw, kind, 0], 'search');
    }
    await check('suggest "' + kw + '"', 'suggest', [kw], 'suggest');
  }
  const first = await check('search song 周杰伦', 'search', ['周杰伦', 'song', 0], 'search');
  const rid = first?.items?.[0]?.id || '228908';
  await check('songs', 'songs', [[rid, '228908']], 'songs');
  await check('detail song', 'detail', [{ provider: 'kuwo', kind: 'song', id: rid }], 'detail');
  await check('detail album', 'detail', [{ provider: 'kuwo', kind: 'album', id: '1293' }], 'detail');
  await check('detail artist', 'detail', [{ provider: 'kuwo', kind: 'artist', id: '336' }], 'detail');
  await check('detail playlist', 'detail', [{ provider: 'kuwo', kind: 'playlist', id: '2867496601' }], 'detail');
  await check('trackPage artist', 'trackPage', [{ provider: 'kuwo', kind: 'artist', id: '336' }, 50], 'trackPage');
  await check('artistAlbums', 'artistAlbums', ['336', 0], 'artistAlbums');
  for (const tier of ['standard', 'hq', 'lossless', 'hires']) {
    await check('playback ' + tier, 'playback', [{ id: rid }, tier, false], 'playback');
  }
  await check('lyrics', 'lyrics', [{ id: rid }], 'lyrics');
  await check('categories', 'categories', [], 'categories');
  for (const id of ['16', '93', '17', '26', '64', '278']) {
    await check('discover charts ' + id, 'discover', ['charts', 0, id], 'discover');
  }
  const mvV = await check('mvVersions 晴天', 'mvVersions', [{ provider: 'kuwo', kind: 'song', id: '228908', title: '晴天' }], 'mvVersions');
  const vid = mvV?.versions?.[0]?.id;
  if (vid) await check('mv 晴天', 'mv', [{ provider: 'kuwo', kind: 'song', id: '228908', title: '晴天', videoID: vid }], 'mv');
  await check('mvVersions 无MV', 'mvVersions', [{ provider: 'kuwo', kind: 'song', id: '1', title: '无' }], 'mvVersions');
  await check('mv 无MV', 'mv', [{ provider: 'kuwo', kind: 'song', id: '1', title: '无' }], 'mv');

  const fails = rows.filter((r) => r[1] === 'FAIL');
  console.log('TOTAL', rows.length, 'PASS', rows.length - fails.length, 'FAIL', fails.length);
  for (const r of rows) console.log(r.join(' | '));
  w.close();
  process.exit(fails.length ? 1 : 0);
})();

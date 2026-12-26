const assert = require('node:assert');
const { create } = require('./dist/kuwo/plugin.cjs');
const { assertValid, normalizePluginResult } = require('C:/Users/Lynn/AppData/Local/Programs/RhineMusicDatabase/resources/MusicBridge/plugins/sdk/models.cjs');

const realFetch = global.fetch;
let cookieJar = {};
const seen = [];
global.fetch = async (url, opts) => {
  const u = String(url);
  seen.push(u);
  if (u.includes('op=pl3_getuserlists')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({
      errcode: 0,
      uid: '987654321',
      plist: [
        { type: 'MOBI_DEFAULT', hidden: 1, id: '0' },
        { type: 'PC_DEFAULT', hidden: 1, id: '0' },
        { type: 'RADIO', hidden: 1, id: '0' },
        { type: 'GENERAL', id: '1780000000123456', title: '我的自建歌单', uname: '测试昵称', pic: '//img1.kuwo.cn/star/albumcover/500/s1.jpg', info: '自建', musicnum: 2, playnum: 12, ispub: false },
        { type: 'MYFAVORITE', id: '1790000000000001', title: '我喜欢的音乐', musicnum: 2 },
      ],
    }) };
  }
  if (u.includes('op=getlistbyuid')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({ result: 'ok', plist: [] }) };
  }
  if (u.includes('op=pl3_getlist')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({
      errcode: 0,
      info: { total: 2, musiclist: [
        { id: '228908', name: '晴天', artist: '周杰伦', album: '叶惠美', duration: 269, pic: 'https://img1.kuwo.cn/star/albumcover/500/s1.jpg' },
        { id: '228909', name: '七里香', artist: '周杰伦', album: '七里香', duration: 260 },
      ] },
    }) };
  }
  return realFetch(url, opts);
};

(async () => {
  const manifest = require('./dist/kuwo/manifest.json');
  const adapter = create({
    cookies: () => cookieJar,
    acceptCookies: (s) => { for (const l of JSON.parse(s)) { const m = l.split(';')[0]; const i = m.indexOf('='); cookieJar[m.slice(0, i)] = m.slice(i + 1); } },
    manifest,
  });

  cookieJar = { kuwo_loginUid: '987654321', kuwo_loginSid: 'sidvalue' };
  const pls = normalizePluginResult('userPlaylists', await adapter.dispatchNative('userPlaylists', ['987654321']));
  assertValid('userPlaylists', pls);
  assert(seen.some((u) => u.includes('op=pl3_getuserlists')), 'pl3_getuserlists must be primary');
  assert(!seen.some((u) => u.includes('op=getlistbyuid')), 'getlistbyuid must not be called when native succeeds');
  assert(pls.items.length === 1 && pls.items[0].id === '1780000000123456');
  assert(pls.items[0].title === '我的自建歌单');
  assert(pls.items[0].cover === 'https://img1.kuwo.cn/star/albumcover/500/s1.jpg');
  assert(pls.items[0].playCount === 12);
  assert.strictEqual(pls.items[0].creatorID, '987654321', 'creatorID must be uid so Qt puts own playlists in lane 2');
  assert.strictEqual(manifest.library.lanes, 5);
  assert.strictEqual(manifest.library.columns.length, 5);
  assert(manifest.library.sourceOrder.includes(3));

  const liked = normalizePluginResult('likedSongs', await adapter.dispatchNative('likedSongs', [0]));
  assertValid('likedSongs', liked);
  assert(liked.items.every((t) => t.kind === 'song'), 'likedSongs items must all be songs');

  const ids = await adapter.dispatchNative('likedIDs', []);
  assertValid('likedIDs', ids);
  assert(ids.join(',') === '228908,228909');

  const state = await adapter.dispatchNative('likedState', [['228908', '999999']]);
  assertValid('likedState', state);
  assert(state['228908'] === 'subscribed' && state['999999'] === 'not-subscribed');

  await adapter.dispatchNative('logout', []);
  assert((await adapter.dispatchNative('account', [])) === null);
  console.log('PERSONAL MUSIC MOCK TESTS ALL PASSED');
  global.fetch = realFetch;
})().catch((e) => { console.error(e); process.exit(1); });

const assert = require('node:assert');
const path = require('node:path');
const { create } = require('./dist/kuwo/plugin.cjs');
const { assertValid, normalizePluginResult } = require('C:/Users/Lynn/AppData/Local/Programs/RhineMusicDatabase/resources/MusicBridge/plugins/sdk/models.cjs');

const realFetch = global.fetch;
let cookieJar = {};
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.includes('op=getlistbyuid')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({
      result: 'ok',
      plist: [
        { id: '1780000000123456', title: '我的自建歌单', type: 'NORMAL', pic: '//img1.kuwo.cn/star/albumcover/500/s1.jpg', musicnum: 2, playnum: 12, uname: '测试' },
        { id: '1790000000000001', title: '我喜欢的音乐', type: 'MYFAVORITE', musicnum: 2 },
      ],
    }) };
  }
  if (u.includes('op=pl3_getlist')) {
    return { ok: true, status: 200, text: async () => JSON.stringify({
      errcode: 0,
      info: { musiclist: [
        { rid: '228908', name: '晴天', artist: '周杰伦', album: '叶惠美', duration: 269, pic: 'https://img1.kuwo.cn/star/albumcover/500/s1.jpg' },
        { rid: '228909', name: '七里香', artist: '周杰伦', album: '七里香', duration: 260 },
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
  assert(pls.items.length === 1 && pls.items[0].id === '1780000000123456');

  const liked = normalizePluginResult('likedSongs', await adapter.dispatchNative('likedSongs', [0]));
  assertValid('likedSongs', liked);
  assert(liked.items.length === 2 && liked.more === false);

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

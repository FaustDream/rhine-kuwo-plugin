'use strict';

/**
 * Rhine Music Database — 酷我音乐适配器插件 (kuwo)
 *
 * 运行于 Rhine 的 Node Worker 内：
 *   Qt MusicApi -> /native/kuwo/<operation> -> create(host).dispatchNative(op, args)
 *
 * 本文件为自包含 CommonJS 单文件，无外部依赖、无 console/stdout 输出。
 * 平台协议、签名、字段归一化全部隔离在插件内，对外只返回 SDK 2.0 统一模型。
 */

const { randomBytes } = require('node:crypto');

const PROVIDER = 'kuwo';
const WEB_ORIGIN = 'https://www.kuwo.cn';
const MOBI_ORIGIN = 'https://mobi.kuwo.cn';
const MOBILE_ORIGIN = 'https://m.kuwo.cn';
const LOGIN_ORIGIN = 'https://i.kuwo.cn';
const LOGIN_REFERER = 'https://h5app.kuwo.cn/';
const NATIVE_PROD = 'kwplayer_ar_12.2.2.0';
const NATIVE_SOURCE = 'kwplayer_ar_12.2.2.0_newpcguanwangmobile.apk';
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 11; SM-G9910) AppleWebKit/537.36 Mobile Safari/537.36';
const MEDIA_UA = 'okhttp/3.10.0';
const CAR_SOURCE = 'kwplayercar_ar_6.0.0.9_B_jiakong_vh.apk';

// 酷我 web 匿名会话 cookie 的 LCG 派生参数
const SECRET_MUL = 9253;
const SECRET_INC = 23;
const SECRET_MOD = 2147483647;
const SECRET_SEED = 59910100;
const SESSION_TTL_MS = 10 * 60 * 1000;

// 音质档位 -> 车载/移动端源 br 参数
const QUALITY_BR = {
  standard: '128kmp3',
  hq: '320kmp3',
  lossless: 'flac',
  hires: '2000kflac',
};
const QUALITY_TIER = {
  standard: 'standard',
  hq: 'hq',
  lossless: 'lossless',
  hires: 'hires',
};
const QUALITY_ORDER = ['hires', 'lossless', 'hq', 'standard'];

// 排行榜：与酷我移动端榜单页一致的 sourceid
const CHARTS = [
  { id: '16', name: '酷我热歌榜' },
  { id: '93', name: '酷我飙升榜' },
  { id: '17', name: '酷我新歌榜' },
  { id: '26', name: '经典怀旧榜' },
  { id: '64', name: '影视金曲榜' },
  { id: '278', name: '古风音乐榜' },
];

const ENCRYPTED_EXT = /\.(mgg|mflac|mggl|mogg|mmp4|mgg9|mflac9|mgg1|mflac1)(?=$|[?#])/i;

let sessionCache = { name: '', value: '', at: 0 };
const loginSessions = new Set();
const userListCache = new Map();
const likedCache = new Map();
const mvVidCache = new Map();
const USER_CACHE_TTL_MS = 60000;

function makeError(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra && typeof extra === 'object') {
    Object.assign(error, extra);
  }
  return error;
}

function uuidV4() {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return (
    h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' +
    h.slice(16, 20) + '-' + h.slice(20, 32)
  );
}

function buildSecret(cookieValue, nonce) {
  let state = SECRET_SEED;
  let out = '';
  for (let i = 0; i < cookieValue.length; i += 1) {
    state = (state * SECRET_MUL + SECRET_INC) % SECRET_MOD;
    const x = cookieValue.charCodeAt(i) ^ Math.floor((state * 255) / SECRET_MOD);
    out += x.toString(16).padStart(2, '0');
  }
  return out + nonce.toString(16).padStart(8, '0');
}

function flex(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function ridOf(value) {
  const text = flex(value).replace(/^MUSIC_/i, '');
  return /^\d{1,20}$/.test(text) ? text : '';
}

function secureUrl(value) {
  const text = flex(value);
  if (!/^https?:\/\//i.test(text)) return undefined;
  return text.replace(/^http:\/\//i, 'https://');
}

function plainText(value) {
  return flex(value)
    .replace(/<[^>]*>/g, '\n')
    .replace(/&nbsp;/g, ' ')
    .replace(/\\n/g, '\n')
    .replace(/\\;\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseDurationSeconds(value) {
  const text = flex(value);
  if (!text) return 0;
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
  const parts = text.split(':');
  let seconds = 0;
  for (const part of parts) {
    if (!/^\d+(\.\d+)?$/.test(part)) return 0;
    seconds = seconds * 60 + Number(part);
  }
  return seconds;
}

function artistRefs(nameText, idText) {
  const names = flex(nameText)
    .split(/\s*&\s*|\s*\/\s*/)
    .map((item) => item.trim())
    .filter(Boolean);
  const primary = flex(idText);
  return names.slice(0, 32).map((name, index) => ({
    id: index === 0 ? primary : '',
    name,
  }));
}

function displayArtist(artists) {
  return artists.map((item) => item.name).join(' / ');
}

function songEntity(raw) {
  const id = ridOf(raw.rid ?? raw.RID ?? raw.musicrid ?? raw.MUSICRID ?? raw.id ?? raw.DC_TARGETID);
  const title = flex(raw.name ?? raw.SONGNAME ?? raw.NAME);
  if (!id || !title) return null;
  const artists = artistRefs(
    raw.artist ?? raw.ARTIST ?? raw.FARTIST ?? raw.AARTIST,
    raw.artistid ?? raw.ARTISTID ?? raw.allartistid,
  );
  const shortCover = flex(raw.web_albumpic_short);
  const cover =
    secureUrl(raw.pic ?? raw.albumpic ?? raw.album_pic ?? raw.MVPIC) ||
    (shortCover ? secureUrl('https://img2.kuwo.cn/star/albumcover/' + shortCover) : undefined);
  const durationSec = raw.duration !== undefined && raw.duration !== null
    ? Number(raw.duration)
    : parseDurationSeconds(raw.DURATION);
  const mvId = flex(raw.mvpayinfo?.vid);
  const entity = {
    provider: PROVIDER,
    kind: 'song',
    id,
    key: PROVIDER + ':song:' + id,
    title,
    artist: displayArtist(artists),
    artists,
    album: flex(raw.album ?? raw.ALBUM) || undefined,
    albumID: ridOf(raw.albumid ?? raw.ALBUMID) || undefined,
    cover,
    duration: Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : undefined,
    mvID: /^\d+$/.test(mvId) ? mvId : undefined,
    extensions: {},
  };
  return entity;
}

function albumEntity(raw) {
  const id = ridOf(raw.albumid ?? raw.albumId ?? raw.id);
  const title = flex(raw.album ?? raw.name ?? raw.title);
  if (!id || !title) return null;
  const artists = artistRefs(raw.artist ?? raw.ARTIST, raw.artistid ?? raw.ARTISTID);
  return {
    provider: PROVIDER,
    kind: 'album',
    id,
    key: PROVIDER + ':album:' + id,
    title,
    artist: displayArtist(artists),
    artists,
    cover: secureUrl(raw.pic ?? raw.album_pic),
    date: flex(raw.releaseDate ?? raw.releasedate) || undefined,
    trackCount: Number.isFinite(Number(raw.total)) ? Number(raw.total) : undefined,
    description: plainText(raw.albuminfo) || undefined,
    extensions: {},
  };
}

function artistEntity(raw) {
  const id = ridOf(raw.id ?? raw.artistid);
  const title = flex(raw.name ?? raw.artist);
  if (!id || !title) return null;
  return {
    provider: PROVIDER,
    kind: 'artist',
    id,
    key: PROVIDER + ':artist:' + id,
    title,
    artist: title,
    artists: [{ id, name: title }],
    cover: secureUrl(raw.pic ?? raw.pic300 ?? raw.pic120),
    extensions: {},
  };
}

function playlistEntity(raw) {
  const id = ridOf(raw.id ?? raw.pid);
  const title = flex(raw.name ?? raw.title);
  if (!id || !title) return null;
  const owner = flex(raw.uname ?? raw.userName);
  return {
    provider: PROVIDER,
    kind: 'playlist',
    id,
    key: PROVIDER + ':playlist:' + id,
    title,
    artist: owner,
    artists: owner ? [{ id: '', name: owner }] : [],
    creatorID: owner || undefined,
    cover: secureUrl(raw.img ?? raw.img500 ?? raw.img300),
    description: plainText(raw.desc ?? raw.info) || undefined,
    playCount: Number.isFinite(Number(raw.listencnt)) ? Number(raw.listencnt) : undefined,
    extensions: {},
  };
}

function pageOf(items, rawCount, total, more) {
  const result = {
    items,
    rawCount: Math.max(0, Math.floor(rawCount)),
    more: Boolean(more && rawCount > 0),
  };
  if (Number.isFinite(total) && total >= 0) result.total = Math.floor(total);
  return result;
}

async function httpGet(url, options) {
  const opts = options || {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 12000);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: opts.headers || {},
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw makeError(503, '酷我音乐接口暂时不可用（' + response.status + '）', {
        retryable: response.status >= 500 || response.status === 429,
        ...(response.status === 429 ? { upstreamHttpStatus: 429, retryAfterMs: 600 } : {}),
      });
    }
    return text;
  } catch (error) {
    if (error && error.code && typeof error.code === 'number') throw error;
    if (controller.signal.aborted) {
      throw makeError(504, '酷我音乐请求超时，请重试', { retryable: true });
    }
    throw makeError(503, '无法连接酷我音乐，请检查网络', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveSession(force) {
  const now = Date.now();
  if (!force && sessionCache.name && sessionCache.value && now - sessionCache.at < SESSION_TTL_MS) {
    return sessionCache;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(WEB_ORIGIN + '/', {
      headers: { 'User-Agent': WEB_UA },
      signal: controller.signal,
    });
    const lines = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie') || ''];
    const prefix = 'Hm_' + 'Iuvt_';
    for (const line of lines) {
      const part = String(line || '').split(';')[0];
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const name = part.slice(0, eq).trim();
      const value = part.slice(eq + 1).trim();
      if (name.startsWith(prefix) && /^[A-Za-z0-9]{16,128}$/.test(value)) {
        sessionCache = { name, value, at: Date.now() };
        return sessionCache;
      }
    }
    if (!response.ok) throw new Error('status ' + response.status);
  } catch (error) {
    if (controller.signal.aborted) {
      throw makeError(504, '酷我音乐会话获取超时，请重试', { retryable: true });
    }
    throw makeError(503, '无法连接酷我音乐，请检查网络', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
  throw makeError(503, '酷我音乐未返回有效会话，请稍后重试', { retryable: true });
}

async function signedGet(url, referer, allowRetry) {
  const retry = allowRetry !== false;
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt += 1) {
    const session = await resolveSession(attempt > 0);
    const target = new URL(url);
    target.searchParams.set('reqId', uuidV4());
    const nonce = 10000000 + Math.floor(Math.random() * 90000000);
    const headers = {
      'User-Agent': WEB_UA,
      'Referer': referer || WEB_ORIGIN + '/',
      'Secret': buildSecret(session.value, nonce),
    };
    headers['Cookie'] = session.name + '=' + session.value;
    let text;
    try {
      text = await httpGet(target.toString(), { headers });
    } catch (error) {
      if (error && error.upstreamHttpStatus === 429 && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 650));
        continue;
      }
      throw error;
    }
    if (/the request is illegal/i.test(text)) {
      if (attempt === 0) {
        sessionCache = { name: '', value: '', at: 0 };
        continue;
      }
      throw makeError(401, '酷我音乐接口鉴权失败，请稍后重试', { retryable: true });
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch (error) {
      throw makeError(502, '酷我音乐返回了无法解析的数据');
    }
    return body;
  }
  throw makeError(503, '酷我音乐接口暂不可用', { retryable: true });
}

async function mobileSignedGet(pathAndQuery, referer, timeoutMs) {
  const text = await httpGet(MOBILE_ORIGIN + pathAndQuery, {
    headers: {
      'User-Agent': MOBILE_UA,
      'Referer': referer || 'https://m.kuwo.cn/newh5app/ranklist',
      'Accept': 'application/json, text/plain, */*',
    },
    timeoutMs: timeoutMs || 12000,
  });
  try {
    return JSON.parse(text);
  } catch (error) {
    throw makeError(502, '酷我音乐返回了无法解析的数据');
  }
}

function checkEnvelope(body, context) {
  if (!body || typeof body !== 'object') {
    throw makeError(502, '酷我音乐返回数据为空');
  }
  if (body.code !== undefined && Number(body.code) !== 200) {
    const code = Number(body.code);
    const msg = flex(body.msg ?? body.message);
    if (code === -1 || /付费|VIP|会员/i.test(msg)) {
      throw makeError(403, '酷我音乐暂不提供此内容的免费访问', { restriction: 'vip' });
    }
    throw makeError(502, '酷我音乐返回错误（' + code + '）' + (msg ? '：' + msg : ''));
  }
  return body;
}

// ---- 安全的 __NUXT__ IIFE 字面量解析（不使用 eval / vm / new Function） ----

function parseLiteralList(src, start) {
  let i = start;
  const values = [];
  const skip = () => {
    while (i < src.length && /\s/.test(src[i])) i += 1;
  };
  const readString = () => {
    const quote = src[i++];
    let out = '';
    while (i < src.length) {
      const ch = src[i++];
      if (ch === '\\') {
        const esc = src[i++];
        if (esc === 'u') {
          const hex = src.slice(i, i + 4);
          out += String.fromCharCode(parseInt(hex, 16) || 0);
          i += 4;
        } else if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else out += esc;
        continue;
      }
      if (ch === quote) break;
      out += ch;
    }
    return out;
  };
  const readValue = () => {
    skip();
    if (src[i] === '"' || src[i] === "'") return readString();
    if (src[i] === '[') {
      i += 1;
      const arr = [];
      skip();
      while (i < src.length && src[i] !== ']') {
        arr.push(readValue());
        skip();
        if (src[i] === ',') { i += 1; skip(); }
      }
      i += 1;
      return arr;
    }
    if (src[i] === '{') {
      i += 1;
      const obj = {};
      skip();
      while (i < src.length && src[i] !== '}') {
        const key = readString();
        skip();
        if (src[i] === ':') i += 1;
        obj[key] = readValue();
        skip();
        if (src[i] === ',') { i += 1; skip(); }
      }
      i += 1;
      return obj;
    }
    if (src.startsWith('void 0', i)) { i += 6; return null; }
    const match = src.slice(i).match(/^(-?\d+(?:\.\d+)?|true|false|null|undefined)/);
    if (match) {
      i += match[0].length;
      const token = match[0];
      if (token === 'undefined' || token === 'null') return null;
      if (token === 'true') return true;
      if (token === 'false') return false;
      return Number(token);
    }
    throw makeError(502, '酷我音乐歌词数据格式变化');
  };
  skip();
  while (i < src.length && src[i] !== ')') {
    values.push(readValue());
    skip();
    if (src[i] === ',') { i += 1; skip(); }
  }
  return values;
}

function parseNuxt(html) {
  const idx = html.indexOf('__NUXT__=');
  if (idx < 0) return null;
  let p = idx + '__NUXT__='.length;
  while (p < html.length && html[p] !== '(') p += 1;
  if (p >= html.length) return null;
  p += 1;
  const fnStart = html.indexOf('function', p);
  if (fnStart < 0) return null;
  const paramsStart = html.indexOf('(', fnStart) + 1;
  const paramsEnd = html.indexOf(')', paramsStart);
  if (paramsEnd < 0) return null;
  const params = html.slice(paramsStart, paramsEnd).split(',').map((s) => s.trim()).filter(Boolean);
  const retIdx = html.indexOf('return', paramsEnd);
  if (retIdx < 0) return null;
  const scriptEnd = html.indexOf('</script>', retIdx);
  const argsStart = html.lastIndexOf('(', scriptEnd > 0 ? scriptEnd : html.length);
  if (argsStart < 0) return null;
  const args = parseLiteralList(html, argsStart + 1);
  let body = html.slice(retIdx + 6, argsStart).trim();
  if (body.endsWith('}')) body = body.slice(0, -1).trim();
  const map = new Map();
  params.forEach((name, index) => {
    map.set(name, JSON.stringify(args[index] === undefined ? null : args[index]));
  });
  let out = '';
  let j = 0;
  while (j < body.length) {
    const ch = body[j];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += body[j++];
      while (j < body.length) {
        const c = body[j++];
        out += c;
        if (c === '\\') { out += body[j++]; }
        else if (c === quote) break;
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const match = body.slice(j).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      const token = match[0];
      const isKey = /^\s*:/.test(body.slice(j + token.length));
      out += isKey ? JSON.stringify(token) : (map.has(token) ? map.get(token) : token);
      j += token.length;
      continue;
    }
    out += ch;
    j += 1;
  }
  return JSON.parse(out);
}

// ---- 核心 API ----

class KuwoApi {
  constructor(host) {
    this.host = host;
  }

  async search(text, kind, offset) {
    const query = flex(text);
    if (!query) return pageOf([], 0, 0, false);
    const type = flex(kind) || 'song';
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const pageSize = 30;
    const pn = Math.floor(start / pageSize);
    const skip = start - pn * pageSize;
    let body;
    let rawList = [];
    let total = NaN;
    let mapper = songEntity;

    if (type === 'song') {
      const params = new URLSearchParams({
        vipver: '1', client: 'kt', ft: 'music', cluster: '0', strategy: '2012',
        encoding: 'utf8', rformat: 'json', mobi: '1', issubtitle: '1',
        show_copyright_off: '1', pn: String(pn), rn: String(pageSize), all: query,
      });
      body = await signedGet(
        WEB_ORIGIN + '/search/searchMusicBykeyWord?' + params.toString(),
        WEB_ORIGIN + '/search/list?key=' + encodeURIComponent(query),
      );
      rawList = body.abslist || (body.data && body.data.list) || [];
      total = Number(body.TOTAL ?? body.total ?? body.data?.total);
      mapper = songEntity;
    } else if (type === 'album') {
      const params = new URLSearchParams({
        key: query, pn: String(pn + 1), rn: String(pageSize), httpsStatus: '1',
      });
      body = checkEnvelope(await signedGet(WEB_ORIGIN + '/api/www/search/searchAlbumBykeyWord?' + params.toString()));
      rawList = body.data?.albumList || [];
      total = Number(body.data?.total);
      mapper = albumEntity;
    } else if (type === 'artist') {
      const params = new URLSearchParams({
        key: query, pn: String(pn + 1), rn: String(pageSize), httpsStatus: '1',
      });
      body = checkEnvelope(await signedGet(WEB_ORIGIN + '/api/www/search/searchArtistBykeyWord?' + params.toString()));
      rawList = body.data?.list || body.data?.artistList || [];
      total = Number(body.data?.total);
      mapper = artistEntity;
    } else if (type === 'playlist') {
      const params = new URLSearchParams({
        key: query, pn: String(pn + 1), rn: String(pageSize), httpsStatus: '1',
      });
      body = checkEnvelope(await signedGet(WEB_ORIGIN + '/api/www/search/searchPlayListBykeyWord?' + params.toString()));
      rawList = body.data?.list || [];
      total = Number(body.data?.total);
      mapper = playlistEntity;
    } else {
      return pageOf([], 0, 0, false);
    }

    const rawCount = rawList.length;
    const items = rawList.slice(skip).map(mapper).filter(Boolean);
    const more = Number.isFinite(total)
      ? start + rawCount < total
      : rawCount === pageSize;
    return pageOf(items, rawCount, Number.isFinite(total) ? total : undefined, more);
  }

  async suggest(text) {
    const result = await this.search(text, 'song', 0);
    const seen = new Set();
    const out = [];
    for (const item of result.items) {
      if (seen.has(item.title)) continue;
      seen.add(item.title);
      out.push(item.title);
      if (out.length >= 8) break;
    }
    return out;
  }

  async songs(ids) {
    const list = Array.isArray(ids) ? ids : [];
    const results = await Promise.allSettled(
      list.map(async (id) => {
        const rid = ridOf(id);
        if (!rid) return null;
        const body = checkEnvelope(
          await signedGet(WEB_ORIGIN + '/api/www/music/musicInfo?mid=' + rid + '&httpsStatus=1'),
        );
        return songEntity(body.data || {});
      }),
    );
    return results
      .filter((entry) => entry.status === 'fulfilled' && entry.value)
      .map((entry) => entry.value);
  }

  async detail(ref) {
    const kind = flex(ref && ref.kind) || 'song';
    const id = ridOf(ref && ref.id);
    if (!id) throw makeError(400, '酷我音乐缺少有效的资源 ID');

    if (kind === 'song') {
      const body = checkEnvelope(
        await signedGet(WEB_ORIGIN + '/api/www/music/musicInfo?mid=' + id + '&httpsStatus=1'),
      );
      const track = songEntity(body.data || {});
      if (!track) throw makeError(404, '酷我音乐未找到该歌曲');
      return [track, [track], []];
    }

    if (kind === 'album') {
      const body = checkEnvelope(
        await signedGet(WEB_ORIGIN + '/api/www/album/albumInfo?albumId=' + id + '&pn=1&rn=100&httpsStatus=1'),
      );
      const data = body.data || {};
      const album = albumEntity(data);
      if (!album) throw makeError(404, '酷我音乐未找到该专辑');
      const tracks = (data.musicList || []).map(songEntity).filter(Boolean);
      return [album, tracks, []];
    }

    if (kind === 'artist') {
      const info = checkEnvelope(
        await signedGet(WEB_ORIGIN + '/api/www/artist/artistInfo?id=' + id + '&httpsStatus=1'),
      );
      const music = checkEnvelope(
        await signedGet(WEB_ORIGIN + '/api/www/artist/artistMusic?artistid=' + id + '&pn=1&rn=50&httpsStatus=1'),
      );
      const rawArtist = (info.data?.artistList || [])[0] || info.data || {};
      const artist = artistEntity({ ...rawArtist, id: rawArtist.id ?? id });
      if (!artist) throw makeError(404, '酷我音乐未找到该歌手');
      const tracks = (music.data?.list || []).map(songEntity).filter(Boolean);
      return [artist, tracks, []];
    }

    if (kind === 'playlist') {
      if (Number(id) > 4294967295 && this.sessionAuth()) {
        const rawTracks = (await this.userPlaylistTracksRaw(id)) || [];
        let meta = { id, name: '酷我歌单' };
        try {
          const { list } = await this.userPlaylistRaw(false);
          const found = list.find((item) => flex(item && (item.id ?? item.pid)) === id);
          if (found) {
            const pic = flex(found.pic || found.picurl || found.img);
            meta = { ...found, id, name: found.title || found.name || '酷我歌单', img: pic.startsWith('//') ? 'https:' + pic : pic, info: found.info || '', listencnt: found.playnum ?? 0 };
          }
        } catch {}
        const playlist = playlistEntity(meta);
        const tracks = rawTracks.map(songEntity).filter(Boolean);
        if (playlist) return [playlist, tracks, []];
      }
      const body = checkEnvelope(
        await signedGet(WEB_ORIGIN + '/api/www/playlist/playListInfo?pid=' + id + '&pn=1&rn=100&httpsStatus=1'),
      );
      const data = body.data || {};
      const playlist = playlistEntity({ ...data, id: data.id ?? id });
      if (!playlist) throw makeError(404, '酷我音乐未找到该歌单');
      const tracks = (data.musicList || []).map(songEntity).filter(Boolean);
      return [playlist, tracks, []];
    }

    throw makeError(400, '酷我音乐不支持该资源类型');
  }

  async trackPage(ref, offset) {
    const kind = flex(ref && ref.kind);
    const id = ridOf(ref && ref.id);
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    if (!id) return pageOf([], 0, 0, false);

    if (kind === 'artist') {
      const pageSize = 50;
      const pn = Math.floor(start / pageSize) + 1;
      const skip = start - (pn - 1) * pageSize;
      const body = checkEnvelope(
        await signedGet(WEB_ORIGIN + '/api/www/artist/artistMusic?artistid=' + id + '&pn=' + pn + '&rn=' + pageSize + '&httpsStatus=1'),
      );
      const rawList = body.data?.list || [];
      const total = Number(body.data?.total);
      const items = rawList.slice(skip).map(songEntity).filter(Boolean);
      const more = Number.isFinite(total) ? start + rawList.length < total : rawList.length === pageSize;
      return pageOf(items, rawList.length, Number.isFinite(total) ? total : undefined, more);
    }

    if (kind === 'album' || kind === 'playlist') {
      const tuple = await this.detail({ provider: PROVIDER, kind, id });
      const all = tuple[1];
      const slice = all.slice(start);
      return pageOf(slice, slice.length, all.length, start + slice.length < all.length);
    }

    return pageOf([], 0, 0, false);
  }

  async artistAlbums(id, offset) {
    const rid = ridOf(id);
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    if (!rid) return pageOf([], 0, 0, false);
    const info = checkEnvelope(
      await signedGet(WEB_ORIGIN + '/api/www/artist/artistInfo?id=' + rid + '&httpsStatus=1'),
    );
    const rawArtist = (info.data?.artistList || [])[0] || info.data || {};
    const name = flex(rawArtist.name);
    if (!name) return pageOf([], 0, 0, false);
    const result = await this.search(name, 'album', start);
    const items = result.items.filter((album) => !album.artists[0]?.id || album.artists[0].id === rid);
    return { ...result, items };
  }

  async playback(track, qualityId, alternative) {
    void alternative;
    const rid = ridOf(track && (track.id ?? track.extensions?.rid));
    if (!rid) throw makeError(400, '酷我音乐缺少有效的歌曲 ID');
    const requested = QUALITY_BR[qualityId] ? qualityId : 'hq';
    const order = QUALITY_ORDER.slice(QUALITY_ORDER.indexOf(requested));
    const candidates = order.length ? order : ['hq'];

    let lastError = null;
    for (const quality of candidates) {
      const br = QUALITY_BR[quality];
      const user = 'C_APK_guanwang_' + Date.now() + String(randomBytes(3).readUIntBE(0, 3));
      const query = new URLSearchParams({
        f: 'web',
        source: CAR_SOURCE,
        from: 'PC',
        type: 'convert_url_with_sign',
        br,
        rid,
        user,
      });
      let body;
      try {
        body = JSON.parse(
          await httpGet(MOBI_ORIGIN + '/mobi.s?' + query.toString(), {
            headers: { 'User-Agent': MEDIA_UA },
            timeoutMs: 12000,
          }),
        );
      } catch (error) {
        lastError = error;
        continue;
      }
      if (Number(body?.code) !== 200 || !flex(body?.data?.url)) {
        lastError = makeError(403, '酷我音乐暂不提供该音质的播放地址', { restriction: 'vip' });
        continue;
      }
      const url = flex(body.data.url);
      if (!/^https?:\/\//i.test(url)) {
        lastError = makeError(502, '酷我音乐返回了无效的播放地址');
        continue;
      }
      if (ENCRYPTED_EXT.test(url)) {
        lastError = makeError(403, '该音质为酷我加密格式，暂不支持直接播放', { restriction: 'vip' });
        continue;
      }
      const format = flex(body.data.format) || (br.endsWith('flac') ? 'flac' : 'mp3');
      const bitrate = Number(body.data.bitrate);
      const trial = flex(body.data.type) !== '' && flex(body.data.type) !== '0';
      return {
        url,
        tier: QUALITY_TIER[quality] || 'hq',
        qualityId: quality,
        providerTier: br,
        format,
        extName: format,
        bitrate: Number.isFinite(bitrate) && bitrate > 0 ? bitrate : undefined,
        trial,
      };
    }

    // 车载源失败时再尝试 web playUrl（需签名）
    try {
      const body = checkEnvelope(
        await signedGet(
          WEB_ORIGIN + '/api/v1/www/music/playUrl?mid=' + rid + '&type=music&httpsStatus=1',
          WEB_ORIGIN + '/',
        ),
      );
      const url = flex(body.data?.url);
      if (/^https?:\/\//i.test(url) && !ENCRYPTED_EXT.test(url)) {
        return { url, tier: 'standard', qualityId: 'standard', providerTier: 'web', format: 'mp3' };
      }
    } catch (error) {
      lastError = error;
    }
    throw lastError || makeError(403, '酷我音乐暂不提供这首歌的播放地址', { restriction: 'vip' });
  }

  async lyrics(track) {
    const rid = ridOf(track && (track.id ?? track.extensions?.rid));
    if (!rid) return null;
    let html;
    try {
      html = await httpGet(MOBILE_ORIGIN + '/newh5app/play_detail/' + rid, {
        headers: { 'User-Agent': MOBILE_UA, 'Referer': MOBILE_ORIGIN + '/newh5app/ranklist' },
        timeoutMs: 12000,
      });
    } catch (error) {
      return null;
    }
    let parsed;
    try {
      parsed = parseNuxt(html);
    } catch (error) {
      return null;
    }
    const rawLrc = parsed?.data?.[0]?.lrc;
    if (!Array.isArray(rawLrc) || !rawLrc.length) return null;
    const lines = rawLrc
      .map((item) => ({
        startMs: Math.max(0, Math.round((Number(item?.time) || 0) * 1000)),
        text: flex(item?.lineLyric).slice(0, 2000),
      }))
      .filter((line) => line.text)
      .sort((a, b) => a.startMs - b.startMs);
    if (!lines.length) return null;
    return {
      version: 1,
      source: PROVIDER,
      timing: 'line',
      offsetMs: 0,
      lines,
      plainText: lines.map((line) => line.text).join('\n').slice(0, 200000),
    };
  }

  async discover(tab, offset, category) {
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const pageSize = 30;
    const pn = Math.floor(start / pageSize) + 1;
    const skip = start - (pn - 1) * pageSize;
    const chartId = /^\d+$/.test(flex(category)) ? flex(category) : '16';
    const body = await mobileSignedGet(
      '/newh5app/wapi/api/www/bang/bang/musicList?bangId=' + chartId + '&pn=' + pn + '&rn=' + pageSize,
    );
    checkEnvelope(body);
    const rawList = body.data?.musicList || [];
    const total = Number(body.data?.num);
    const items = rawList.slice(skip).map(songEntity).filter(Boolean);
    const more = Number.isFinite(total) ? start + rawList.length < total : rawList.length === pageSize;
    return pageOf(items, rawList.length, Number.isFinite(total) ? total : undefined, more);
  }

  async categories() {
    return CHARTS.map((item) => ({ id: item.id, name: item.name }));
  }

  async loginBegin(method) {
    if (method && method !== 'qr') {
      throw makeError(400, '酷我音乐只支持扫码登录');
    }
    const params = new URLSearchParams({
      devId: '0', devName: 'PC', src: 'mbox', from: 'pc',
      devType: 'PC', devResolution: '1024*768',
    });
    const text = await httpGet(LOGIN_ORIGIN + '/qrlogin/token?' + params.toString(), {
      headers: { 'User-Agent': WEB_UA, 'Referer': LOGIN_REFERER },
      timeoutMs: 12000,
    });
    let body;
    try {
      body = JSON.parse(text);
    } catch (error) {
      throw makeError(502, '酷我音乐扫码初始化失败，请稍后重试');
    }
    const token = flex(body?.token);
    if (Number(body?.ret) !== 0 || !token) {
      throw makeError(502, '酷我音乐未返回扫码令牌（' + flex(body?.msg || body?.ret) + '）');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    let image;
    try {
      const response = await fetch(
        LOGIN_ORIGIN + '/qrlogin/qrcode/unionPC/' + encodeURIComponent(token),
        { headers: { 'User-Agent': WEB_UA, 'Referer': LOGIN_REFERER }, signal: controller.signal },
      );
      if (!response.ok) throw makeError(502, '酷我音乐二维码图片获取失败');
      image = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (error && error.code) throw error;
      throw makeError(503, '酷我音乐二维码图片获取失败，请检查网络', { retryable: true });
    } finally {
      clearTimeout(timer);
    }
    if (!image.length || image[0] !== 0xff || image[1] !== 0xd8) {
      throw makeError(502, '酷我音乐返回的二维码图片无效');
    }
    if (loginSessions.size > 16) loginSessions.clear();
    loginSessions.add(token);
    return {
      token,
      qrImage: 'data:image/jpeg;base64,' + image.toString('base64'),
      pollIntervalMs: 1500,
    };
  }

  async loginPoll(token) {
    const qrToken = flex(token);
    if (!qrToken) throw makeError(400, '登录二维码已失效，请重新生成');
    const text = await httpGet(LOGIN_ORIGIN + '/qrlogin/check/' + encodeURIComponent(qrToken), {
      headers: { 'User-Agent': WEB_UA, 'Referer': LOGIN_REFERER },
      timeoutMs: 12000,
    });
    let body;
    try {
      body = JSON.parse(text);
    } catch (error) {
      return { code: 801, status: 'waiting', message: '等待扫码' };
    }
    const ret = Number(body?.ret);
    const payload = body && typeof body.data === 'object' && body.data ? body.data : body;
    const uid = flex(payload?.uid ?? payload?.userid);
    const sid = flex(payload?.sid);
    if (ret === 0 && uid && sid && uid !== '0') {
      const info = body && typeof body.userInfo === 'object' && body.userInfo ? body.userInfo : {};
      const nickname = flex(info.nickName || info.name || payload.nickname || payload.uname || '酷我用户');
      const lines = [
        'kuwo_uid=' + uid + '; Path=/',
        'kuwo_sid=' + sid + '; Path=/',
        'kuwo_loginUid=' + uid + '; Path=/',
        'kuwo_loginSid=' + sid + '; Path=/',
        'userid=' + uid + '; Path=/',
        'sid=' + sid + '; Path=/',
        'loginSid=' + sid + '; Path=/',
        'kuwo_nickname=' + encodeURIComponent(nickname) + '; Path=/',
      ];
      this.host.acceptCookies(JSON.stringify(lines));
      loginSessions.delete(qrToken);
      userListCache.delete(uid);
      likedCache.delete(uid);
      return {
        code: 200,
        status: 'confirmed',
        account: { uid, nickname },
      };
    }
    if (ret === 1002) {
      return { code: 802, status: 'scanned', message: '已扫码，请在酷我 App 中确认登录' };
    }
    if (ret === -1 || ret === 1003 || ret === 1004) {
      loginSessions.delete(qrToken);
      return { code: 800, status: 'expired', message: '二维码已过期，请重新生成' };
    }
    return { code: 801, status: 'waiting', message: flex(body?.msg) || '等待扫码' };
  }

  async loginCancel(token) {
    if (token) loginSessions.delete(flex(token));
    else loginSessions.clear();
    return true;
  }

  sessionAuth() {
    const cookies = (this.host.cookies && this.host.cookies()) || {};
    const uid = flex(cookies['kuwo_uid'] || cookies.kuwo_loginUid || cookies.userid);
    const sid = flex(cookies['kuwo_sid'] || cookies.kuwo_loginSid || cookies.sid || cookies.loginSid);
    return uid && sid ? { uid, sid } : null;
  }

  requireSession() {
    const session = this.sessionAuth();
    if (!session) {
      throw makeError(401, '请先使用酷我 App 扫码登录', { authExpired: false });
    }
    return session;
  }

  nativeCookieHeader(session) {
    return 'user=0,ct=11,cv=12220,chid=newpcguanwangmobile,tmeAppID=kwplayer,loginUid=' + session.uid + ',loginSid=' + session.sid + ',appUid=0,rom=android';
  }

  nativeParams(session, op, extra) {
    const params = new URLSearchParams({
      op, uid: session.uid, sid: session.sid, encode: 'utf-8', plat: 'ar',
      devid: '0', user: '0', imei: '0', prod: NATIVE_PROD, source: NATIVE_SOURCE,
      corp: 'kuwo', locationid: '1', approval: 'false', city: '', province: '',
      ttime: String(Date.now()), devicetype: 'android', allpay: '0', notrace: '1',
      oaid: '', vipMode: '0',
    });
    for (const [key, value] of Object.entries(extra || {})) params.set(key, value);
    return params.toString();
  }

  nativeHeaders(session) {
    return {
      'User-Agent': WEB_UA,
      'Cookie': 'uid=' + session.uid + '; sid=' + session.sid + '; appuid=0; apiversion=52',
      'Cookies': this.nativeCookieHeader(session),
      'Referer': WEB_ORIGIN + '/',
    };
  }

  async userPlaylistRaw(force) {
    const session = this.requireSession();
    const cached = userListCache.get(session.uid);
    if (!force && cached && Date.now() - cached.at < USER_CACHE_TTL_MS) return cached;

    let list = null;
    let authFailed = false;
    // Primary: native cloud-sync directory (pl3_getuserlists). Web getlistbyuid
    // often answers result=ok with an empty plist for cloud-synced accounts.
    try {
      const query = this.nativeParams(session, 'pl3_getuserlists', { recommend: '1' });
      const text = await httpGet('https://nplserver.kuwo.cn/pl.svc?' + query, {
        headers: this.nativeHeaders(session),
        timeoutMs: 15000,
      });
      const body = JSON.parse(text);
      const errcode = body && body.errcode !== undefined ? Number(body.errcode) : 0;
      if (String(body && body.errcode) === '1000') authFailed = true;
      const uidMatches = !body || !body.uid || flex(body.uid) === session.uid;
      if (errcode === 0 && uidMatches && Array.isArray(body.plist)) {
        list = body.plist.filter((item) => {
          if (!item || typeof item !== 'object') return false;
          const kind = flex(item.type);
          if (kind !== 'GENERAL' && kind !== 'MYFAVORITE') return false;
          if (Number(item.hidden || 0) !== 0) return false;
          return flex(item.id) !== '0' && !!flex(item.id);
        });
      }
    } catch (error) {
      if (error && error.code === 401) throw error;
    }

    if (!list && !authFailed) {
      const params = new URLSearchParams({
        op: 'getlistbyuid', bigid: '1', uid: session.uid, encode: 'utf8',
        pn: '0', rn: '1000', loginUid: session.uid, loginSid: session.sid,
        plat: 'ar', prod: 'kwplayer_ar', newver: '3',
      });
      try {
        const text = await httpGet('https://nplserver.kuwo.cn/pl.svc?' + params.toString(), {
          headers: {
            'User-Agent': WEB_UA,
            'Cookie': 'u'+'serid=' + session.uid + '; sid=' + session.sid + '; loginSid=' + session.sid,
            'Referer': WEB_ORIGIN + '/',
          },
          timeoutMs: 15000,
        });
        const body = JSON.parse(text);
        if (flex(body && body.reason) === 'USER_INVALID') authFailed = true;
        else if (body && body.result === 'ok' && Array.isArray(body.plist)) list = body.plist;
      } catch (error) {
        if (error && error.code === 401) throw error;
      }
    }

    if (authFailed) {
      throw makeError(401, '酷我登录已失效，请重新扫码', { authExpired: true });
    }
    if (!list) {
      throw makeError(503, '酷我音乐歌单列表获取失败，请稍后重试', { retryable: true });
    }
    const entry = { at: Date.now(), list };
    userListCache.set(session.uid, entry);
    if (userListCache.size > 8) userListCache.delete(userListCache.keys().next().value);
    return entry;
  }
  findFavoritePid(list) {
    for (const item of list || []) {
      if (flex(item && item.type) === 'MYFAVORITE') {
        return flex(item.id ?? item.pid);
      }
    }
    return '';
  }

  async userPlaylistTracksRaw(pid) {
    const session = this.requireSession();
    const query = this.nativeParams(session, 'pl3_getlist', { pid: flex(pid), sig: '0' });
    const text = await httpGet('https://nplserver.kuwo.cn/pl.svc?' + query, {
      headers: this.nativeHeaders(session),
      timeoutMs: 20000,
    });
    let body;
    try {
      body = JSON.parse(text);
    } catch (error) {
      throw makeError(503, '酷我音乐歌单内容解析失败，请稍后重试', { retryable: true });
    }
    if (body && String(body.errcode) === '1000') {
      throw makeError(401, '酷我登录已失效，请重新扫码', { authExpired: true });
    }
    if (body && body.errcode !== undefined && Number(body.errcode) !== 0) {
      return null;
    }
    const data = body && typeof body.data === 'object' && body.data ? body.data : body;
    const info = data && typeof data.info === 'object' && data.info ? data.info : data;
    if (info && Array.isArray(info.musiclist)) return info.musiclist;
    if (data && Array.isArray(data.musiclist)) return data.musiclist;
    if (body && Array.isArray(body.musiclist)) return body.musiclist;
    return [];
  }

  async userPlaylists(uid) {
    const session = this.sessionAuth();
    const ownerID = flex(uid) || (session && session.uid) || '';
    const { list } = await this.userPlaylistRaw(false);
    const items = [];
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      if (flex(raw.type) === 'MYFAVORITE') continue;
      const id = flex(raw.id ?? raw.pid);
      if (!id) continue;
      const pic = flex(raw.pic || raw.picurl || raw.img);
      const item = playlistEntity({
        ...raw,
        id,
        name: raw.title || raw.name || raw.listname || '酷我歌单',
        img: pic.startsWith('//') ? 'https:' + pic : pic,
        uname: raw.uname || raw.username || raw.creator || '',
        info: raw.info || raw.desc || '',
        listencnt: raw.playnum ?? raw.playcount ?? 0,
      });
      if (item) {
        // Qt 用 creatorID == 当前账号 uid 判定「我的歌单」(lane 2) 与「收藏的歌单」(lane 3)；
        // 填昵称会让自建歌单全部落到收藏栏，点击时被当成第三方歌单打开。
        item.creatorID = ownerID || undefined;
        item.special = false;
        items.push(item);
      }
    }
    return pageOf(items, list.length, items.length, false);
  }
  async likedTracksRaw() {
    const session = this.requireSession();
    const cached = likedCache.get(session.uid);
    if (cached && Date.now() - cached.at < USER_CACHE_TTL_MS) return cached.all;
    const { list } = await this.userPlaylistRaw(false);
    const favPid = this.findFavoritePid(list);
    if (!favPid) {
      likedCache.set(session.uid, { at: Date.now(), all: [] });
      return [];
    }
    let rawTracks = await this.userPlaylistTracksRaw(favPid);
    if (!rawTracks && favPid.length <= 10) {
      const body = checkEnvelope(
        await signedGet(WEB_ORIGIN + '/api/www/playlist/playListInfo?pid=' + favPid + '&pn=1&rn=300&httpsStatus=1'),
      );
      rawTracks = (body.data && body.data.musicList) || [];
    }
    const tracks = (rawTracks || []).map(songEntity).filter(Boolean);
    likedCache.set(session.uid, { at: Date.now(), all: tracks });
    if (likedCache.size > 4) likedCache.delete(likedCache.keys().next().value);
    return tracks;
  }

  async likedSongs(offset) {
    const start = Math.max(0, Math.floor(Number(offset) || 0));
    const all = await this.likedTracksRaw();
    const slice = all.slice(start, start + 50);
    return pageOf(slice, slice.length, all.length, start + slice.length < all.length);
  }

  async likedIDs() {
    const all = await this.likedTracksRaw();
    return all.map((track) => track.id).filter(Boolean);
  }

  async likedState(ids) {
    const all = await this.likedTracksRaw();
    const liked = new Set(all.map((track) => track.id));
    const result = {};
    for (const id of Array.isArray(ids) ? ids : []) {
      result[id] = liked.has(flex(id)) ? 'subscribed' : 'not-subscribed';
    }
    return result;
  }

  async logout() {
    const expired = [
      'kuwo_uid=', 'kuwo_sid=',
      'kuwo_loginUid=', 'kuwo_loginSid=', 'userid=', 'sid=', 'loginSid=', 'kuwo_nickname=',
    ].map((entry) => entry + '; Path=/; Max-Age=0');
    this.host.acceptCookies(JSON.stringify(expired));
    userListCache.clear();
    likedCache.clear();
    return true;
  }

  async account() {
    const session = this.sessionAuth();
    if (!session) return null;
    const cookies = this.host.cookies();
    let nickname = flex(cookies.kuwo_nickname) || '酷我用户';
    try { nickname = decodeURIComponent(nickname); } catch {}
    return { uid: session.uid, nickname };
  }

  async associatedMvId(track) {
    const explicit = flex(track && (track.videoID || track.mvid));
    if (explicit) return explicit;
    const rid = ridOf(track && track.id);
    if (!rid) return '';
    const cached = mvVidCache.get(rid);
    if (cached && Date.now() - cached.at < 600000) return cached.vid;
    const body = checkEnvelope(
      await signedGet(WEB_ORIGIN + '/api/www/music/musicInfo?mid=' + rid + '&httpsStatus=1'),
    );
    const vid = flex(body.data && body.data.mvpayinfo && body.data.mvpayinfo.vid);
    if (vid && vid !== '0') {
      mvVidCache.set(rid, { at: Date.now(), vid });
      if (mvVidCache.size > 128) mvVidCache.delete(mvVidCache.keys().next().value);
      return vid;
    }
    return '';
  }

  async mvVersions(track) {
    const vid = await this.associatedMvId(track);
    if (!vid) return { versions: [] };
    return { versions: [{ id: vid, title: '官方 MV' }] };
  }

  async mv(track) {
    const vid = await this.associatedMvId(track);
    if (!vid) return null;
    const text = await httpGet(
      'https://nmobi.kuwo.cn/mobi.s?f=web&type=get_url_by_vid&vid=' + encodeURIComponent(vid),
      { headers: { 'User-Agent': WEB_UA, 'Referer': WEB_ORIGIN + '/' }, timeoutMs: 12000 },
    );
    const fields = {};
    for (const line of text.split('\n')) {
      const eq = line.indexOf('=');
      if (eq > 0) fields[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    const raw = flex(fields.url);
    if (!/^https?:\/\//i.test(raw)) return null;
    const resolution = 720;
    return {
      id: vid,
      url: secureUrl(raw) || raw,
      resolution,
      availableResolutions: [resolution],
    };
  }

  async capabilities() {
    return (this.host.manifest && this.host.manifest.capabilities) || {};
  }
}

function create(host) {
  const manifest = (host && host.manifest) || {};
  const operations = new Set(
    Object.entries(manifest.operations || {})
      .filter(([, enabled]) => enabled === true)
      .map(([name]) => name),
  );
  const api = new KuwoApi(host);
  return {
    async dispatchNative(operation, args) {
      if (!operations.has(operation) || typeof api[operation] !== 'function') {
        const error = new Error('酷我音乐插件不支持该接口：' + String(operation || ''));
        error.code = 400;
        throw error;
      }
      return api[operation].apply(api, Array.isArray(args) ? args : []);
    },
    async capabilities() {
      return manifest.capabilities || {};
    },
  };
}

module.exports = { create };

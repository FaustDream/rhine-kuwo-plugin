'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const SRC = path.join(ROOT, 'sources', 'kuwo');
const DIST = path.join(ROOT, 'dist', 'kuwo');
const VERSION = '0.4.0';
const OUT = path.join(ROOT, 'kuwo-' + VERSION + '.rhineplugin');
const RUNTIME_FILES = ['LICENSE', 'THIRD-PARTY-NOTICES.md', 'sbom.cdx.json'];

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// --- 最小 ZIP32 Store 写入器（无 ZIP64、无加密、无路径穿越） ---
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosDate, dosTime };
}

function writeZip(entries, outputPath) {
  const now = dosDateTime(new Date());
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8); // Store
    local.writeUInt16LE(now.dosTime, 10);
    local.writeUInt16LE(now.dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(now.dosTime, 12);
    central.writeUInt16LE(now.dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  fs.writeFileSync(outputPath, Buffer.concat([...locals, ...centrals, eocd]));
}

function main() {
  const entryBuf = fs.readFileSync(path.join(SRC, 'plugin.cjs'));
  const code = entryBuf.toString('utf8');
  // 移动端 libnode 18 完整 ICU 缺失与 IPC 安全约束
  const forbidden = [/console\./, /new Function\s*\(/, /\beval\s*\(/, /\\p\{/, /\\P\{/];
  for (const pattern of forbidden) {
    if (pattern.test(code)) throw new Error('入口包含禁止结构：' + pattern);
  }
  fs.mkdirSync(DIST, { recursive: true });
  fs.copyFileSync(path.join(SRC, 'plugin.cjs'), path.join(DIST, 'plugin.cjs'));
  const files = [];
  for (const name of RUNTIME_FILES) {
    const buf = fs.readFileSync(path.join(SRC, name));
    fs.writeFileSync(path.join(DIST, name), buf);
    files.push({ path: name, sha256: sha256(buf), size: buf.length });
  }
  const manifest = {
    schemaVersion: 2,
    apiVersion: '2.0',
    id: 'kuwo',
    version: VERSION,
    kind: 'third-party',
    publisher: 'Rhine Community',
    license: 'MIT',
    attribution: 'THIRD-PARTY-NOTICES.md',
    sbom: 'sbom.cdx.json',
    requiresHost: '>=2.0 <3.0',
    requiresClient: '>=1.4.0 <3.0.0',
    entry: { file: 'plugin.cjs', sha256: sha256(entryBuf), size: entryBuf.length },
    files,
    runtime: {
      hosting: ['module'],
      platforms: ['windows', 'macos', 'linux', 'ios', 'android'],
      bundled: true,
      mobileBundled: true,
      diagnosticsOrdinal: 10,
    },
    display: {
      name: '酷我音乐',
      label: 'KUWO',
      detail: '搜索 · 播放 · 歌词 · 排行榜',
      sessionLabel: 'KUWO SESSION',
      archiveIdPrefix: 'KUWO ID / ',
      order: 7,
    },
    capabilities: {
      search: true,
      suggest: true,
      resolveLink: false,
      detail: true,
      playback: true,
      preview: false,
      lyrics: true,
      account: true,
      login: true,
      vip: false,
      discover: true,
      categories: true,
      userPlaylists: true,
      likedSongs: true,
      likedAlbums: false,
      mv: true,
      officialPlayback: true,
      alternativeSource: false,
    },
    operations: {
      search: true,
      suggest: true,
      songs: true,
      detail: true,
      artistAlbums: true,
      trackPage: true,
      playback: true,
      lyrics: true,
      discover: true,
      categories: true,
      loginBegin: true,
      loginPoll: true,
      loginCancel: true,
      logout: true,
      account: true,
      userPlaylists: true,
      likedSongs: true,
      likedIDs: true,
      likedState: true,
      mv: true,
      mvVersions: true,
    },
    quality: {
      default: 'hq',
      options: [
        { id: 'standard', label: '标准', tier: 'standard' },
        { id: 'hq', label: 'HQ 高品质', tier: 'hq' },
        { id: 'lossless', label: 'SQ 无损', tier: 'lossless' },
        { id: 'hires', label: 'Hi-Res 高解析', tier: 'hires' },
      ],
    },
    library: {
      columns: ['搜索结果', '喜欢的歌曲', '我的歌单'],
      lanes: 3,
      visibleLanes: [0, 1, 2],
      sourceOrder: [1, 2, 0],
      likedModel: 'likedIDs',
    },
    search: { enabled: true, maxQueryLength: 60, suggest: true, parseLinks: false },
    discover: {
      enabled: true,
      defaultTab: 'charts',
      tabs: [{ id: 'charts', label: '酷我排行榜' }],
    },
    lyrics: { sources: ['kuwo'], fallback: [], matchMode: 'strict', rateLimitMs: 0 },
    media: {
      hosts: ['kuwo.cn', '*.kuwo.cn'],
      alternativeHosts: ['*.kwcdn.kuwo.cn'],
      coverHosts: ['kuwo.cn', '*.kuwo.cn'],
      allowHttp: true,
      schemePolicy: 'http-or-https',
      userAgent: 'okhttp/3.10.0',
    },
    login: {
      required: false,
      methods: [
        {
          id: 'qr',
          type: 'qr',
          label: '酷我 App 扫码登录',
          scanHint: '打开酷我 App → 我的 → 扫一扫',
        },
      ],
      pollIntervalMs: 1500,
      pollTimeoutMs: 180000,
      failureMessages: {
        expired: '二维码已过期，请重新生成',
        failed: '扫码登录失败，请重新生成二维码',
      },
    },
    credentials: {
      namespace: 'kuwo',
      shape: 'opaque',
      secretState: true,
      auth: {
        anyOf: [
          {
            allOf: [
              { cookie: 'kuwo_uid', nonEmpty: true },
              { cookie: 'kuwo_sid', nonEmpty: true },
            ],
          },
        ],
        expiredCodes: [401],
      },
      legacy: { default: false },
    },
    cache: {
      version: VERSION + '-1',
      ttlByOperation: {
        songs: 86400,
        detail: 21600,
        artistAlbums: 21600,
        trackPage: 21600,
        search: 900,
        suggest: 900,
        discover: 900,
        categories: 3600,
        userPlaylists: 60,
        likedSongs: 60,
        likedIDs: 60,
      },
      diskOperations: ['songs', 'detail', 'artistAlbums', 'search', 'discover'],
      disk: 'guest',
      maxEntries: 256,
      invalidateOn: ['login', 'logout'],
    },
    strings: {
      loginHint: '使用酷我 App 扫码登录，可使用账号与个人歌单',
      accountNote: '酷我音乐为独立来源',
    },
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(DIST, 'manifest.json'), manifestBuf);
  const entries = [
    { name: 'manifest.json', data: manifestBuf },
    { name: 'plugin.cjs', data: entryBuf },
    ...RUNTIME_FILES.map((name) => ({ name, data: fs.readFileSync(path.join(DIST, name)) })),
  ];
  writeZip(entries, OUT);
  console.log('BUILT', OUT, fs.statSync(OUT).size, 'bytes', 'entry', entryBuf.length, 'bytes');
}

main();

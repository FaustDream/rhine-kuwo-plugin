# 酷我音乐插件（kuwo）— Rhine Music Database

可直接通过客户端「插件管理 → 添加插件包」导入的 `.rhineplugin` 文件：`kuwo-0.4.1.rhineplugin`。

## 能力范围

- 扫码登录：酷我 App 扫码（`loginBegin` / `loginPoll` / `loginCancel` / `logout` / `account`），使用官方 `i.kuwo.cn/qrlogin/*` 接口，成功后持久化 `uid` / `sid` 凭据与昵称
- 我的音乐（个人音乐）：
  - `userPlaylists`：我的歌单列表（以 `pl.svc?op=pl3_getuserlists` 原生云同步为主，Web 族 `getlistbyuid` 兜底；过滤 `hidden=1` 与系统类型；`creatorID` 设为当前账号 uid，使自建歌单落在客户端 lane 2「我的歌单」）
  - `likedSongs` / `likedIDs` / `likedState`：「我喜欢」歌曲（自动定位 `type=MYFAVORITE` 系统歌单并用 `pl3_getlist` 读取曲目）
  - 个人自建 / 64 位大 ID 歌单详情自动走会话内 `pl3_getlist`，避免 Web 接口 32 位截断读到他人歌单
- 关联 MV：`mvVersions` / `mv`，通过歌曲 `mvpayinfo.vid` 关联官方 MV，`nmobi.kuwo.cn` 取 MP4 直链（HTTPS，720p 档）
- 搜索：歌曲 / 专辑 / 歌手 / 歌单，含搜索建议
- 详情：单曲、专辑、歌手（含完整歌曲分页）、歌单
- 播放：标准 / HQ / SQ 无损 / Hi-Res 四档音质
- 歌词：逐行时间轴歌词
- 发现：酷我官方排行榜（热歌、飙升、新歌、经典怀旧、影视金曲、古风）

收藏专辑、云端歌单写入和评论未声明，客户端不会调用对应接口。未登录时个人歌单/喜欢返回 401 引导登录，不会报「插件不支持该接口」。

## 导入与升级

1. 打开 Rhine Music Database，进入「插件管理」。
2. 选择「添加插件包」/ 导入 `.rhineplugin`，选中 `kuwo-0.4.1.rhineplugin`。
3. 在确认页核对名称「酷我音乐」、发布者「Rhine Community」与版本 `0.4.1` 后确认安装（会覆盖已装旧版本）。
4. 切换到「酷我音乐」来源，扫码登录后即可在「我的音乐」查看「喜欢的歌曲」和「我的歌单」。

## 目录

- `sources/kuwo/plugin.cjs`：自包含插件入口与上游适配器
- `dist/kuwo/`：打包产物目录，内容与 `.rhineplugin` 一致
- `build.cjs`：生成 manifest 摘要并重新打包 `.rhineplugin`
- `validate.cjs`：调用本机客户端的 `plugin-control-cli.cjs` 做静态校验与初始化验证
- `smoke.cjs`：通过本机客户端 `worker.cjs` 对 operation 做联网与模型校验
- `audit.cjs`：49 项联网回归（5 个关键词 × 4 类搜索 + 建议、详情、分页、四档音质、歌词、6 个榜单、MV）
- `test-personal.cjs`：个人歌单 / 喜欢的歌曲 / 红心状态 / 登出的离线模拟测试（含 SDK 模型校验）

## 实现要点

- 酷我 Web 匿名会话 cookie + LCG `Secret` 请求头 + `reqId` 签名，会话失效自动刷新重试
- 扫码登录返回 `data:image/jpeg;base64,...` 的 `qrImage`；轮询码：1001 等待、1002 已扫码、0 + uid/sid 确认、1003/1004/-1 过期
- 个人歌单列表 60 秒进程内缓存；`sid` 失效（`USER_INVALID` / `errcode=1000`）抛带 `authExpired` 的结构化 401
- 播放地址走 `mobi.kuwo.cn` 车载源，按音质回退，遇到加密格式（mgg/mflac）自动降档
- 歌词从移动端详情页 `__NUXT__` 字面量安全解析，不使用 `eval` / `vm`
- 所有元数据归一化为 SDK 2.0 的 Entity / Page / PlaybackSource / LyricsDocument

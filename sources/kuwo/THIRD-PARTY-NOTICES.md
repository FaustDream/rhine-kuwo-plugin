# 第三方声明 — 酷我音乐插件 (kuwo)

本插件为 Rhine Music Database 的第三方社区适配器，仅通过酷我音乐公开接口读取公开曲库元数据、播放地址与歌词，不包含酷我音乐客户端代码、账号凭据或加密解密模块。

| 组件 | 用途 | 许可 | 来源 |
| --- | --- | --- | --- |
| Node.js 内置模块 `node:crypto` | 生成 UUID 与随机数 | MIT | Node.js 项目 |
| 酷我音乐 Web / 移动端公开接口 | 搜索、详情、播放地址、歌词、排行榜 | 服务条款归酷我音乐所有 | https://www.kuwo.cn |

实现参考（仅参考公开协议与算法思路，未复制其源码）：

- `landv/kuwo-cli`（MIT）— 酷我 Web 匿名会话与 `Secret` 头派生算法、移动端播放接口
- `hutaolv/hutao-music` — 酷我排行榜与移动端详情页歌词数据来源
- `Rhine-Music-Database/Rhine-Plugin-Market` 的 `sources/bodian` 与 `docs/` — Rhine 插件 SDK 契约与适配流程

免责声明：本插件与酷我音乐无官方关联；接口变更或风控可能导致部分功能不可用，用户应遵守对应平台的服务条款与当地法律法规。

# MineRadio 歌词联动接入指南

面向 MineRadio Windows 桌面版开发者 Minux。tsmusicbot 通过一条连接推送单台机器人的曲名、歌手和播放进度。MineRadio 使用自己的平台会话查询歌词，并把同一条时间线应用到所有当前曲目歌词展示。

## 连接与鉴权

```http
GET /api/integrations/mineradio/v1/bots/{botId}/events
Authorization: Bearer tsmb_...
Accept: text/event-stream
```

- `botId` 是 tsmusicbot WebUI 中对应机器人的 ID。也可从现有 `GET /api/bot` 返回的 `bots[].id` 和 `bots[].name` 查找。把 ID 作为单个路径片段编码。
- 用现有账户在 WebUI 的设置页生成 API Key。也接受 `X-API-Key`。API Key 继承账户在其他 REST 接口上的权限。看板使用专门的成员账号，仅分配目标机器人，并关闭该账号的播放控制、队列管理等操作权限。订阅本身只需要机器人访问权限。
- 配置项为服务地址、机器人 ID、API Key，以及局域网 HTTP 开关。支持 HTTPS 和同机 HTTP。局域网 HTTP 只允许显式启用的私有 IP 地址，例如 `192.168.1.20`，并在设置中提示密钥会明文传输。Windows 同机地址可用 `localhost`、`127.0.0.1` 或 `::1`。部署在子路径时，保留服务地址的路径前缀。
- 客户端禁止自动跟随重定向，并使用正常的 TLS 证书校验。把 Key 放在请求头内，凭据字段从日志、错误报告和返回给渲染器的配置中剔除。

PowerShell 联调示例。先在当前环境设置 `TSMUSICBOT_API_KEY`，替换 `bot-id` 和服务地址。执行后应立即看到 `snapshot`，再在 WebUI 或 TeamSpeak 中操作机器人。

```powershell
curl.exe -N --fail-with-body `
  -H "Authorization: Bearer $env:TSMUSICBOT_API_KEY" `
  -H "Accept: text/event-stream" `
  "http://127.0.0.1:3000/api/integrations/mineradio/v1/bots/bot-id/events"
```

## 事件格式

成功响应为 `200` 和 `Content-Type: text/event-stream; charset=utf-8`。每条消息以空行结束。JSON 按 UTF-8 解码，HTTP 数据块可能拆开一条事件或包含多条事件。客户端应按 SSE 帧解析，跳过未知事件和字段，并把注释计入连接保活。

```text
event: snapshot
data: {"track":{"playId":"4a0d7d6f-2fd1-4756-9366-a21050b31cbb","title":"示例曲目","artist":"示例歌手","durationMs":216000,"source":{"platform":"netease","id":"123456"}},"state":"playing","positionMs":34280}

event: position
data: {"state":"paused","positionMs":38500}

event: position
data: {"state":"paused","positionMs":12800}

: keepalive

event: snapshot
data: {"track":null,"state":"idle","positionMs":0}

event: end
data: {"reason":"unauthorized"}

```

| 字段 | 含义 |
| --- | --- |
| `track.playId` | 本次播放的标识。重复播放同一首也会生成新值。同一次播放的暂停、继续、拖动和音源恢复沿用原值。适合防止过时的查询覆盖新曲。 |
| `track.title`、`track.artist` | 显示和搜索用的原始文本。歌手可能为空，标题可包含换行和分隔符。按 JSON 解析并以文本渲染。 |
| `track.durationMs` | 可选的有效播放时长，单位毫秒。试听片段使用片段时长，可能从完整曲目的中段开始。协议没有片段在完整曲中的起始偏移。 |
| `track.source` | 可选的目录提示 `{ platform, id }`。只包含 `netease`、`qq`、`kugou` 的可用曲目 ID。ID 按字符串保存。 |
| `positionMs` | 机器人采样时的曲内位置，单位毫秒。拖动和校准可使它减小。客户端以收到事件的本地单调时间为基准，无需比较两台机器的系统时间。 |
| `state` | `playing` 推进，`paused` 和 `buffering` 冻结，`idle` 和 `offline` 清空曲目。`idle` 表示机器人已连接但无可展示的播放，`offline` 表示机器人未连接 TeamSpeak。 |
| `end.reason` | `unauthorized` 表示凭据失效，`forbidden` 表示机器人访问权被撤销，`bot_removed` 表示机器人已删除。收到后结束自动重连，等待用户修正配置。 |

首连、重连、切歌和清空都会发 `snapshot`。曲目解析期间可能短暂收到 `idle`，随后才收到下一首。暂停、继续、拖动或进入及恢复缓冲时发送 `position`。播放中约每 15 秒收到一次校时更新。空闲、离线、暂停或缓冲期间，连续 15 秒没有其他消息时发送注释心跳。一次拖动或暂停可能跟随一条最终位置校准。队列和音量变化无需发包，消息中也没有队列、音频 URL、歌词或平台登录资料。

连接时的 `401`、`403`、`404` 分别表示凭据无效或缺失、机器人未授权、已授权但机器人不存在。收到 `404` 时也检查服务版本和路径是否正确。连接中仍会复查密钥及权限，持续静默时最迟在下一次心跳复查。传输断开时，下次连接会收到完整快照。

## MineRadio 客户端实现

### 主进程订阅和时钟

在 `desktop/main.js` 管理单条连接，按现有可信主窗检查注册专用 IPC。在 `desktop/preload.js` 暴露配置、开始、停止和状态订阅方法。主进程使用 Electron `safeStorage` 保存密钥，向渲染器只发送当前快照和连接状态。切换配置、切换机器人、退出或恢复系统时，取消旧请求，再按当前配置恢复订阅。退出和重连时释放定时器和监听器。

```mermaid
flowchart LR
  Bot["tsmusicbot 播放事件"] --> Main["MineRadio 主进程"]
  Main --> Clock["渲染器共享歌词时钟"]
  Main --> Track["当前曲目"]
  Track --> Query["MineRadio 目录与歌词缓存"]
  Query --> Lyrics["当前歌词状态"]
  Clock --> Views["全部当前播放歌词界面"]
  Lyrics --> Views
```

- 收到 `snapshot` 立即替换本地快照。连接后的第一条有效快照应先于增量消息处理。同一 `playId` 的重连可复用已加载的歌词。收到 `position` 时只更新当前曲目的播放状态和时间。
- 为每条有效位置记录 `performance.now()`。播放时用 `positionMs + (performance.now() - receivedAt)` 逐帧推进，在已知有效时长处封顶。收到暂停或缓冲状态后直接应用该位置并冻结。网络断开时冻结在最后估算位置并显示重连状态。连续 18 秒无新位置时停止外推，连续 40 秒无任何有效 SSE 帧时主动重连。
- 网络中断或服务临时错误时按 1、2、4 秒指数退避，最长 30 秒。收到首个有效快照后重置退避。`401`、`403`、`404` 和上述终止事件等待重新配置。系统休眠恢复后重连并用新快照校时。

### 歌词查找与版本匹配

先用平台提示构造现有 MineRadio 歌词适配器所需的曲目对象。下表的路径都是 **MineRadio 本地 HTTP 服务** 的接口。

| tsmusicbot `source` | MineRadio 歌词查询 |
| --- | --- |
| `netease` | 将 `id` 作为 `/api/lyric?id=<id>` 的网易云曲目 ID。 |
| `qq` | 纯数字 ID 填 `qqId`，其余填 `mid`。对应 `/api/qq/lyric` 的 `id` 或 `mid`。 |
| `kugou` | 将复合 ID `<hash>\|<albumAudioId>\|<albumId>` 拆开。用 `hash` 和非零 `albumAudioId` 查询 `/api/kugou/lyric`。已知时长时，`duration` 使用秒。 |

复用 `06-lyrics/00-lyrics-fetch-parse.js` 的接口映射、缓存和解析逻辑。精确 ID 无法取得可用歌词或没有平台提示时，通过 `05-playback/07-search.js` 的平台搜索适配层做一轮查询。直接调用查询层，保留用户当前打开的搜索页和搜索历史。

搜索候选须匹配规范化后的标题和歌手。保留现场、翻唱、伴奏和重制等版本信息，结合已知时长消除歧义。只接受能明确辨认版本的结果，无法辨认或无歌词时显示标题和歌手。试听片段的时长仅作为播放范围。无法确认其歌词起点时显示标题，并保留用户的手动校准入口。利用现有歌词缓存复用已匹配的结果。对搜索或歌词抓取设置 8 秒超时，切歌、换机器人或退出时取消旧查询，并在应用结果前检查连接代次与 `playId`。

### 接入每处当前歌词展示

进入联动时暂停 MineRadio 本地音频及本地自动续播，保留本地队列、曲目和进度。联动期间从同一份外部播放状态读取歌词曲目、位置、时长与播放状态。退出时取消订阅、清理外部状态、恢复本地曲目和控制，等用户手动续播。

| 入口 | MineRadio 仓库中的接入位置 |
| --- | --- |
| 当前歌词身份、解析、翻译与偏移 | 从 `05-playback/06-track-detail-lyrics-actions.js` 的 `currentLyricSong()` 和 `06-lyrics/00-lyrics-fetch-parse.js` 接入外部曲目。复用歌词状态、翻译和用户偏移，不改本地 `trackSwitchToken`。 |
| 舞台、全屏、粒子、逐字高亮 | 从 `02-visual/14-stage-lyrics-rendering.js` 的 `stageLyricPlaybackSeconds()` 和各处歌词帧更新接入共享时钟。核对 `playing` 和 `audio` 的门控仍允许绘制外部歌词。 |
| 桌面悬浮、完整桌面及壁纸 | 在 `10-shell/04-desktop-overlay-fullscreen.js` 将共享曲目、时钟和状态接入现有歌词 IPC 载荷。桌面悬浮窗继续从主窗接收状态。 |
| 进度区的歌词预览和校准 | 从 `06-lyrics/04-progress-seek.js` 和 `06-lyrics/06-lyric-timing-offset.js` 接入同一时钟。联动时进度和播放控制仅显示状态。 |

表中渲染器路径以 MineRadio 的 `public/js/modules/` 为根。新增模块需补进 `public/js/index-loader.js` 的显式加载清单。更多项目结构见 MineRadio 自己的 `docs/ARCHITECTURE.md` 第 4、6、9 节。

## 部署与验收

- 反代应为该路由转发 `Authorization`，关闭响应缓冲和压缩，读超时至少 45 秒。nginx 对应 `proxy_buffering off`、`gzip off` 和 `proxy_read_timeout 60s`。升级服务器后先用 `curl -N` 确认首帧即时到达且心跳逐条到达，再启用客户端。
- 分别验证局域网 HTTP 和 HTTPS 反代。确认首连、重连、停止、机器人离线、删除机器人、吊销 Key、授权收窄各自进入预期状态。连续播放 45 秒，确认曲目元数据只出现在快照中，稳态约每 15 秒只到一条位置消息。
- 验证连续切歌、同曲重播、快速连切、播放和暂停时前后拖动、无人自动暂停、缓冲恢复，以及 Spotify 连续切歌。歌词已缓存时，正常局域网下的状态变化应在 1 秒内反映到所有歌词入口。
- 测试旧歌词请求晚到、同名不同版本、无匹配、断网、休眠恢复。检查全屏、桌面悬浮、完整桌面及壁纸界面从同一位置继续。确认退出后本地队列和进度可继续使用。

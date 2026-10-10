# 会话交接:侧边浏览器

写给下一次接手的人。**这不是用户报告的转述,是这次会话里实际发生的事**——包括走不通的路、被推翻的结论、以及为什么。

- 日期:2026-10-04
- 仓库:`E:\agent project\dsh-sidebrowser`
- 插件:`@dsh-external/dsh-client-ui-sidebrowser`
- 装机位置:`C:\Users\18002\.dsh\profiles\desktop\node_modules\@dsh-external\dsh-client-ui-sidebrowser`

---

## 目录

0. [一分钟版本](#0-一分钟版本)
1. [这个插件是什么](#1-这个插件是什么)
2. [环境事实](#2-环境事实不要重查)
3. [架构:模块与数据流](#3-架构模块与数据流)
4. [线协议](#4-线协议)
5. [已解决的问题](#5-已解决的问题)
6. [当前仍然坏的](#6-当前仍然坏的)
7. [确认走不通的路](#7-确认走不通的路这一节最值钱)
8. [已排除的假设](#8-已排除的假设附依据)
9. [被推翻的结论](#9-被推翻的结论)
10. [全部测量数据](#10-全部测量数据)
11. [没做的事](#11-没做的事按优先级)
12. [和用户协作的约定](#12-和用户协作的约定)
13. [队友在这轮里做了什么](#13-队友在这轮里做了什么)
14. [命令速查](#14-命令速查)
15. [文档索引](#15-文档索引)

---

## 0. 一分钟版本

| | |
|---|---|
| 架构 | **没变,也不要变。** Host 驱动一个真实 Chrome,用 CDP screencast 把画面投到右侧栏面板,用户的输入经同一条通路回传。 |
| 测试 | **669 个,28 个文件,全绿**(`pnpm test`,exit 0) |
| 真浏览器验收门 | `verify:live:quality` 24/24 · `verify:live:aspect` 24/24 · **`verify:live:tabs` 48/48** · `verify:live:fetch` 16/16 · `verify:live` 17/17 · `verify:real` 40/40 · `verify:deepseek-web` 44/44(离线)/ 50/50(`SIDEBROWSER_LIVE=1`) |
| **`lib/` 是否已同步到 profile** | **是,而且逐字节相同。** `lib/client.js` 295406 B、`lib/index.js` 585831 B、`lib/style.css` 12680 B,repo 与 profile 三份全 SAME。 |
| **用户看到的是新版吗** | **是。** 用户已于 **2026-10-05 08:56:26** 重启(PID 7560 持有 19387),晚于 00:40 的构建。**已用真实请求验证**:`POST /tabs/open {"url":"about:blank"}` 返回 HTTP 200(修好前是 400 `bad-url`),空 URL 仍正确被拒。⚠️ 早期版本这里写的是"PID 6600,起于 21:47,还没重启"——**那是错的**,电脑在那之后关过机,那个 PID 早就不存在了,是我没重查。 |
| 用户最后一次反馈 | 本轮修复的入口:比例拉伸、不会动态调整比例、中文输入法、滚动丢顶部。第 6 节有根因。 |
| 本轮的额外发现 | 验收门自己**每跑一次泄漏一个临时 profile**(85 个,1.1 GB),且 `verify:live:quality` 的 PSNR 检查**约四次一挂**。两者都已修,见第 6.2 节。另有两个 jsdom 测试**每跑一次泄漏两个空目录**(累计 86 个),也已修。 |

---

## 1. 这个插件是什么

DSH(DeepSeek Harness)Web GUI 的右侧栏浏览器。**核心约束:DeepSeek / Bing / 百度 / 有道全都禁止被 iframe 嵌套**(`X-Frame-Options` / `frame-ancestors`),所以内嵌 webview 的路子对这几个站——也就是这个插件存在的理由——是死的。

于是:Host 启动一个真实 Chrome,用 CDP 驱动它,把画面投到面板里。

**用户拥有的能力:**
- 模型可以读页面、点击、输入、按键、滚动、导航、管理标签页、截图(5 个 `browser_*` 工具)
- 登录态保存在一个专用 Chrome profile 里,跨 DSH 重启保留
- 选中文本后弹「AI 解释」(走 DeepSeek 网页版,不消耗 API 额度)和「翻译」

**用户不具备的能力(镜像架构的固有限制):**
- 页面自己的光标形状
- 原生滚动帧率(被 30fps 卡住)
- IME 候选窗与远端光标同坐标空间

---

## 2. 环境事实(不要重查)

| 事实 | 值 | 怎么确认的 |
|---|---|---|
| 用户用的是 **DSH 桌面应用**,不是 Web GUI | 界面 origin 是 `dsh-app://app/`,**不是 http(s)** | 用户亲口确认 |
| 显示缩放 | **1.5×**(`AppliedDPI=144`,屏幕 1707×1067 物理像素) | `HKCU:\Control Panel\Desktop\WindowMetrics` |
| 浏览器里的 `devicePixelRatio` | **1.5**,不是 1 也不是 2 | 真机 |
| 插件 Chrome 的 profile | `%TEMP%\dsh-sidebrowser-18002`(稳定路径) | `driver.resolveUserDataDir` |
| 它的调试端口 | **每次重启都变** —— dpr 变更会重启 Chrome | 用 `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'"` 从命令行反查 `--remote-debugging-port=` |
| 插件服务端口 | `19387` | 启动时打印 |
| **用户经常忘记重载客户端** | 连续三轮把我们已修好的 bug 报回来 | 三次 |
| 信任围栏 | 所有路由要过 `isTrustedSidebrowserRequest`;桌面壳会删掉 `Origin` 和 `sec-fetch-site`,靠 `dsh-auth-*` cookie 过 | `src/host/routes.ts` |

---

## 3. 架构:模块与数据流

```
客户端(GUI 渲染进程)
  panel.tsx ──── LiveSurface ──── useLiveSocket ──┐
      │            (输入捕获)      (传输选择)      │
      │                                          │
      ├─ selection-popup.tsx (翻译 / AI解释)      │
      └─ surfaces.tsx (注册 tab、自动弹出轮询)     │
                                                 │
  ┌──────────────────────────────────────────────┘
  │  传输 A:WebSocket(页面是 http(s) origin 时)
  │  传输 B:HTTP 长轮询(桌面壳,或其他传输失败时)
  ▼
Host(Node 进程,监听 127.0.0.1:19387)
  routes.ts        /frame /state /text /click /live/* + 信任围栏
  live-gateway.ts  帧扇出、输入分发、视口锁定、viewer 引用计数
  │
  ▼
  screencast-bridge.ts   持有唯一一条 Page.startScreencast,跟随标签切换
  │
  ▼
  driver.ts / cdp-client.ts   Chrome + CDP(扁平会话)
```

### 关键文件

| 文件 | 职责 |
|---|---|
| `src/index.ts` | Host 装载入口:配置 schema、Chrome driver、截图流、实时网关、agent 工具、路由注册 |
| `src/browser/driver.ts` | Chrome 生命周期 + CDP。新增:`startScreencast` / `stopScreencast` / `onScreencastFrame` / `dispatchMouse` / `dispatchKey` / `setDeviceMetrics` / `setDeviceScaleFactor` / `setComposition` / `measureViewport` |
| `src/browser/screencast-bridge.ts` | 持有唯一一条投屏,跟随选中标签切换,把帧扇出给订阅者 |
| `src/browser/screenshot-stream.ts` | **旧的**定时抓 PNG 路径,现在是最后兜底,不再常用 |
| `src/host/live-gateway.ts` | WebSocket + 长轮询两条传输;视口锁定;viewer 引用计数;viewer 存活 5 秒才停源 |
| `src/host/routes.ts` | 所有 `/api/sidebrowser/*` 路由与信任围栏 |
| `src/host/agent-tools.ts` | 5 个 `browser_*` 工具;每次调用 `noteBrowserActivity()` 让 `/reveal` 计数 +1 |
| `src/client/panel.tsx` | 面板:工具栏、状态行、诊断行、输入条(⌨)、页面文本(T)、标签页条 |
| `src/client/panel/live-surface.tsx` | 实时画面元素:输入捕获、加宽决策、几何、点击映射 |
| `src/client/panel/use-live-frame.ts` | `useLiveSocket`(双传输)、`useLiveFrame`(旧的轮询兜底)、线类型 |
| `src/client/deepseek-web.ts` | AI解释 / 翻译:导航、打字、等回答、抽取 |
| `src/client/selection.ts` | 选区识别(词 / 句)与位置 |
| `src/client/surfaces.tsx` | tab 注册、页脚按钮、**自动弹出开关**、reveal 轮询器 |

---

## 4. 线协议

### 传输 A:WebSocket —— `ws://127.0.0.1:<port>/api/sidebrowser/live`

**客户端 → Host**(JSON 文本):

| 消息 | 含义 |
|---|---|
| `{"t":"hello","w":cssPx,"h":cssPx,"dpr":1..2,"urgent"?:true}` | 面板尺寸。`urgent` 表示"不等 park 满,立刻发" |
| `{"t":"in","e":{…}}` | 一个输入事件。`e.k==="m"` 鼠标,`e.k==="k"` 键盘 |
| `{"t":"ime","update":{"phase":"start\|update\|end","data":s,"selectionStart":n,"selectionEnd":n}}` | 输入法组合 |
| `{"t":"ping"}` | 保活 |

**Host → 客户端**:

- **二进制** `[0x01][uint32BE width][uint32BE height][JPEG bytes]` —— 一帧
- `{"t":"meta","id","url","title","phase"}` —— 页面身份
- `{"t":"hello-ok","w","h","dpr"}` —— 实际生效的尺寸
- `{"t":"cursor","cursor":"pointer"}` —— 指针下的页面光标形状
- `{"t":"viewport","layoutWidth","layoutHeight","contentWidth"?}` —— 紧跟在帧后
- `{"t":"ime-ok"}`

### 传输 B:HTTP 长轮询

| 路由 | 说明 |
|---|---|
| `GET /live/frame?since=&wait=&w=&h=&dpr=` | 长轮询。`200` + 二进制 + 头 `x-dsh-frame-id` / `x-dsh-url` / `x-dsh-title` / `x-dsh-layout-width` / `x-dsh-layout-height` / 条件性 `x-dsh-content-width`;无新帧 `204`。`wait` 钳制 0..3000 |
| `POST /live/input` | body 就是 `{"t":"in","e":{…}}`;答 `{ok:true}` 或 `{ok:false,error}` |
| `POST /live/composition` | body `{"t":"ime","update":{…},"enter":bool}`;答 `{ok:true}` |
| `POST /live/viewport` | 显式上报尺寸 |

### 路由全表

`/config` `/state` `/client-report` `/client-report-state` `/window` `/navigate` `/back` `/forward` `/reload` `/tabs` `/tabs/open` `/tabs/close` `/tabs/select` `/screenshot` `/frame` `/text` `/click` `/type` `/key` `/scroll` `/eval-safe` `/reveal` `/live/frame` `/live/input` `/live/composition` `/live/viewport` + WebSocket `/live`

---

## 5. 已解决的问题

### 5.1 画面原本完全不能交互
旧 `panel.tsx` 只渲染 `<img>`,**没有任何指针/滚轮/键盘处理器**。用户点不动、滚不动、打不了字。现在有 `live-surface.tsx` 做输入捕获与回传。

### 5.2 双传输层
桌面壳无法构造 WebSocket(`dsh-app://app/` 派生不出 `ws://`)。所以有 `ws` 和 `poll` 两条通路,共用一个帧源。面板在诊断行显示当前走哪条。socket 重试耗尽会**自动切到长轮询**(不回退到老截图)。

### 5.3 画面清晰度(根因三层,缺一不可)

| 层 | 事实 |
|---|---|
| 1 | `Emulation.setDeviceMetricsOverride` 的 `deviceScaleFactor` **不放大 screencast 帧**。dsf=2/3、加 screenWidth、startScreencast 前后,全部 750×658。只有进程级 `--force-device-scale-factor` 才行 |
| 2 | **帧头在说谎**。之前把 `metadata.deviceWidth/Height` 当帧像素发出去,而 Chrome 那是 **CSS 像素的 `innerWidth`**。即使帧真是 1500 宽,包头也写 750 |
| 3 | **Chrome 在 `Page.startScreencast` 那一刻定死帧尺寸**。bridge 原来先 start、后下发视口 → 即使 flag 已生效也永远 750×658。改成**先 emulation 再 start** |

第 4 个陷阱:`maxWidth/maxHeight` **真的**会降采样,cap 小于设备像素就产出比面板还小的帧。上限从 4000 提到 **8192**,让 Chrome 先削(它的天花板约 6000×8000)。

代价:dpr≠1 时首次连接可能重启 Chrome 一次。Host 侧 2.95s,端到端实测 **5.2s**。dpr=1 永不重启。

### 5.4 闪烁
**根因是"拆了再装"的每秒 21 次自激回环**,不是"重设视口"。修法:停止决策从"250ms 宽限期"改成 **`IDLE_STOP_MS = 5000` 空闲超时**,请求节奏完全不参与决策。socket 关闭 / 请求被 abort / 出错仍然立即释放。

实测:修复前 12 秒 257 次 stopScreencast;修复后 60 秒 **0 次**、静态页只剩 2 帧握手。

另有一个放大器也修了:**重启期间被放弃的轮询原来被当成"用户关了侧栏"** → 释放 viewer → 停源 → 客户端走退避阶梯回来时源已经没了。实测 16s → 5.2s。

### 5.5 翻译
- 有道 URL 从死的 `?key=`(只渲染官网首页)改成 `/result?word=…&lang=en`
- 翻译打开后被别的导航抢走会**抢回来**,并提示 `site-moved`
- **`engineForSelection` 的静默兜底**从 `find(id === wanted) ?? ENGINES[0]`(miss 时返回**有道**)改成 `AUTO_ENGINES: Record<'word'|'phrase', TranslationEngine>` 直接持有引擎对象 —— 改名或漏掉变成**编译错误**
- 分流判据实测正确:34 字中文句子 → Bing,107 字英文句子 → Bing,`photosynthesis` → 有道。阈值:**CJK ≤ 4 字符算词,Latin 单 token ≤ 24 字符算词**
- **默认值不一致**:客户端默认 `'youdao'`,Host schema 默认 `'auto'`,而且下拉框根本没有 auto 选项 —— 已修

### 5.6 中文输入
输入条是真 `<textarea>`,组合由浏览器原生处理,提交走 `Input.imeSetComposition`(空) + `Input.insertText`,再由 Host 发一个 Enter。

实测:组合中 / 提交 / 取消三条序列正确;**React 18 UMD 真页面的受控输入框 state 跟得上、DOM 留得住**。

### 5.7 输入保真度(逐条实测)

| 手势 | 结论 |
|---|---|
| 左键 / 中键 / 右键 | ✅(`auxclick` b1/b2 都转发,右键屏蔽了面板自身菜单) |
| Ctrl/Alt/Shift 点击 | ✅(`modifiers=2` 等到达 MouseEvent) |
| 双击 | ✅(`detail` 1→2) |
| Ctrl+A/C/X | ✅ |
| **粘贴** | ✅ Ctrl+V → 页面收到 `paste`,`clipboardData` 是真实剪贴板内容 |
| `window.open` / target=_blank | ⚠️ 新标签被创建并 adopt,**但不会自动选中**,用户看不到 |
| **Ctrl+L / Ctrl+R** | ❌ 做不到。事件只发给页面,浏览器 chrome 不参与 |

**修掉的真 bug**:Ctrl+V 发的是 `key:'v', text:'v'` —— **带 text 的 keyDown 会让页面把那个字母真的插进去**,所以两个最常用的快捷键在偷偷打字母。

### 5.8 光标形状
`getComputedStyle(document.elementFromPoint(x,y)).cursor`,在真实 `mouseMoved` 上求、限流 33ms + 同位置 50ms,随输入调用的返回值回来。选择 `Runtime.callFunctionOn`(p50 1ms,页面帧率不受影响)而不是 DOM+CSS(三次往返,p50 2ms)。**没有往页面注入任何脚本。**

### 5.9 其它
- 底部快捷入口行和地址表单删了,「页面文本」挪到顶部 `T` 按钮
- `cursor: none` 去掉,系统光标恢复显示
- `LIVE_INPUT_THROTTLE_MS` 30→16,`LIVE_POLL_MIN_INTERVAL_MS` 40→16
- 标签页条标题截断,tab strip 是最后一行
- 挂载时不再无条件导航到 `defaultUrl`(那是翻译跳 DeepSeek 的真凶之一)

---

## 6. 当前仍然坏的

> **本节的 §6.0–§6.3 是上一批反馈的记录,保留作背景。本轮(八条反馈)的结论见下面的 §6.5。**

用户最后一次反馈(附两张 GitHub 页面截图):

1. **比例拉伸严重** —— 页面被拉变形
2. **不会动态调整比例** —— 用户补充:"我需要经常改变这个侧栏的比例,需要动态调整比例"
3. **中文输入法仍然无法使用**
4. **往下滚动会让网页上面的部分消失**
5. **各种操作逻辑猎奇**

### 6.5 本轮八条反馈(已构建 + 已同步 + 已验证)

用户附了五张截图,逐条对应如下。**每一条都是真机缺陷,不是旧构建的假象** ——
用户已经重启过,看的就是当时的构建。

| # | 反馈 | 根因 | 状态 |
|---|---|---|---|
| 1 | "明明发出去了,却显示我没发出去" | 三层叠加,见 6.5.1 | ✅ 已修 + 已测 |
| 2 | "页面闪动,左右进度条时有时无" | 帧交换(contain 穿透 fill),见 6.5.2 | ✅ 已修 + 已测 |
| 3 | "收起右侧栏再打开,比例不对,必须手动拉" | `releaseViewport` 清了 emulation,重开时 hello 被去重 | ✅ 已修 + 已测 |
| 4 | "每个标签页显示同一内容,改一个全跟着改" | 三个独立缺陷,见 6.5.3 | ✅ a/c 已修;b 见 §11 |
| 5 | "这个底侧栏有什么用" | 那就是标签条,被放在面板底部 | ✅ 已移到工具栏下方 |
| 6 | "有时 host 连不上" | 丢包后 `socketGivenUp` **永久**latch,见 6.5.4 | ✅ 已修 + 已测 |
| 7 | "输入框有时无效;希望能自动插入、输入法位置对齐" | 打开时没给焦点;拒绝发送时丢字 | ✅ 已修 + 已测 |
| 8 | "滚轮有时能滚,有时不能" | 无条件 `preventDefault` + `data-live` 门,见 6.5.5 | ✅ 已修 + 已测 |

#### 6.5.1 症状 1:三层根因,全部实测复现

**(a) 客户端超时比 CDP 上限还短。** 客户端 `DEFAULT_TIMEOUT_MS` 是 20 000,而 CDP 每条命令的
上限是 30 000(`src/browser/cdp-client.ts:99`)。对一个慢站点实测 13/13 次请求全部超过 20 s,
并且**聚簇在 ~30 000 ms**:`Page.navigate timed out after 30000ms`、`/screenshot` 30056 ms、
`/frame` 30011 ms、`/text` 30023 ms `eval-failed`。
→ 客户端在 20 s 就报失败,而主机的操作在 30 s 才真正超时,**中间 10 秒里所有慢操作都被误报成失败**。
已把客户端上限提到 **35 000**,并删掉三处 `{timeoutMs: 25_000}` 覆盖。

**(b) 校验把"读不到"当成"没写进去"。** `verifyInserted` 对"读取失败"和"文字不在页面里"
返回同一个 `false`。→ 改成三态 `ComposerNoteTone = 'ok' | 'bad' | 'unknown'`:
读不到就是 `unknown`("无法确认"),只有真的读到了页面、且里面确实没有这段文字才是 `bad`。

**(c) 截断方向错了。** `full.slice(0, cap)` 保留页面**顶部**,而聊天的**最新一条在底部**,
所以刚发出去的消息恰好被截掉,于是"页面里没有出现这段文字"。
→ 新增可选 `fromEnd` 标志(`EXTRACT_TEXT_EXPRESSION` 取 `(cap, includeInventory, fromEnd)`),
聊天类页面(`src/client/deepseek-web.ts` 两处)改用它。

#### 6.5.2 症状 2:帧交换造成闪动

轮询回退用的 `<img class="frame">`(`object-fit: contain`)在 `LiveSurface`(`fill`)**下面**。
`socketLive` 原本是 `socket.state === 'live' && socket.frame !== undefined`,
而 `state` 会瞬时翻转 —— 每一次翻转都会让**另一个缩放比例的副本**透出来再收回去,
表现就是"闪一下,左右滚动条跟着出现又消失"。
用户两张百度截图宽度差 **6 px**、高度差 **11 px**,正好等于滚动条。

→ 用 `socketEverLiveRef` 把"曾经 live 过"latch 住。
**另外**:`.probe/viewport-flap.mjs` 在 attach/detach/idle-stop 全程采样页面布局,
**84/84 次完全相同**(`512x302 sw=15 sh=15`),所以页面侧布局是稳的,
**两条滚动条其实一直在** —— 画面里的"时有时无"纯粹是上面这个缩放副本造成的。

#### 6.5.3 症状 4:三个互相独立的缺陷

**(a) `refreshTargets()` 竞态 —— 已复现两次。** `listTabs()` 每次轮询都调用它,没有锁;
而 `open()` 要等 `attachSession` 之后才把记录放进 `tabs`。于是**并发的那次快照**会把这个
还没登记的 target 当成新标签页**再收养一遍**,同一个 `targetId` 上出现两个条目。
实测:`tab-22/23/24` 共用 `91C044AA…`;`tab-28..33` 共用 `9F4B97DF`。
→ `pendingTargets` 预留集 + `refreshInFlight` 合并并发刷新。回归测试已做变异验证。

**窗口比"竞态"这个词暗示的宽得多(由 `verify:live:tabs` 的变异测试量出)。** 它不是毫秒级
的窗口,而是**整个加载期间**都开着:`open()` 要等 attach **加上** `waitForLoad`,页面越慢,
窗口越宽。同一个 fixture 换成 1200 ms 的慢页面后,一次变异就产出
**25 条记录共用一个 target**(`target … was claimed by 10 ids: tab-12, tab-3, tab-4…`)。
所以 `pendingTargets` 和 `refreshInFlight` 两个修复都是承重的,新门禁分别钉住它们。

**变异测试还量出一件事:`about:blank` 永远走不到那个守卫。** 在 `snapshotTargets` 里,
untrackable 的 URL 在 `pendingTargets` 检查**之前**就 `continue` 了。所以任何"新标签页
还是空白"的场景都**看不到**这个缺陷——一条只建空白页就断言"没有重复"的检查是**空洞的**,
它在有缺陷的驱动上照样通过。`scripts/verify-live-tabs.mjs` 因此专门加了慢页面一节。

**(b) 收养即抢选中 —— 已按用户决定修复(手势窗口)。** `refreshTargets` 会收养任何 page
target,原本在 `autoSelectNewTabs !== false` 且有旧选中时**无条件自动选中它**,于是实测
CDP 注入的弹窗在 ≤2 s 内把画面从 `tab-25` 抢走,用户看到的是"我随便改一个标签页,
所有的页面就会跟着改"。

这条与 §11 的产品决定冲突——**两边都是真实报告,而在 CDP 的线上它们是同一个事件**:
`Target.getTargets` 里没有任何字段说明这个标签页是不是人点出来的。于是驱动从唯一知道
答案的地方补上这个事实:**它自己刚刚有没有往页面里送过输入**。

- `noteUserInput()` 在每条真正到达页面的输入路径上打时间戳;
- `userInputIsRecent()` 判定是否在 `USER_GESTURE_WINDOW_MS = 2_500` 内;
- `refreshTargets()` 只在 `hadSelection && added.length > 0 && userInputIsRecent()` 时
  才移动选中。

**排除项和包含项一样重要**,因为排除掉的那几项都是"页面在用户只是看着它的时候持续收到的
输入",算进去就等于把窗口永久焊开、让定时弹窗永远像用户点出来的:
指针移动/hover、滚轮、`keyUp`、单独的修饰键(`MODIFIER_KEYS`)、未提交的 composition。
**包含**:合成点击(`synthesizeClick`)、`mousePressed`/`mouseReleased`、`keyDown` 与
`pressKey`(非修饰键)、composition `commit`、非空 `typeText`(即 `插入`)。

**没有削弱 `4ed452b` 保证**:手势测试只能作用于"本次快照第一次收养"的标签页,
重新列同一批 target 仍然 `added.length === 0`,选中不动。驱动自己 `open()` 的标签页
不经过这里,永远选中。

回归测试:`tests/live-newtab.test.ts` 18 个用例。做了三次变异验证——
去掉手势门(回到无条件选中)→ 3 个 FAIL;改成永不选中(恢复原 bug)→ 5 个 FAIL;
把 hover 也算成手势 → 1 个 FAIL。

**(c) 地址栏导航不带 tabId。** `navigate` 只发 `{ url }`,于是"我随便改一个标签页的网址,
所有的页面就会跟着改"。→ 改成带 `activeTabIdRef.current`。

#### 6.5.4 症状 6:`socketGivenUp` 是永久闩锁

重试阶梯耗尽后 `setSocketGivenUp(true)` 移交长轮询 —— 移交本身是对的,
但它是**永久**的:`socketGivenUp` 从不清除。而面板是长命的(侧栏能开一整个会话),
socket 失败的原因**通常就是 Host 在重启**。于是**一次重启就把面板永久降级到慢轮询**,
用户看到的就是"host 连不上" —— Host 早回来了,面板再没试过。

→ 轮询报告 live 时清除该标志(= Host 确实在应答),socket effect 随之重跑。
**有界**:`SOCKET_RECOVERY_LIMIT = 2`,因为"Host 重启"和"代理封了 upgrade"从这里看是一样的,
无界重试会把一个好端端的轮询反复拆掉。回归测试已做变异验证
(恢复旧闩锁 → 面板停在 `poll`,FAIL)。

#### 6.5.5 症状 8:滚轮被吞

两个独立原因:
1. 滚轮的 `preventDefault()` 在**检查是否发得出去之前**就调用了。socket 掉线期间手势
   **哪边都没到** —— 页面没收到,侧栏的默认行为又已经被取消。
2. `data-live='false'` 给整个 surface 设了 `pointer-events: none`。
   而 `data-live` 由 `socket.connected === false` 驱动 —— 也就是**画面还在屏幕上**,
   但滚轮和点击被静默禁用。

→ 滚轮只在 `socket.send(...)` 返回 true 时才 `preventDefault`;
`data-live` 改成看 `socket.frame !== undefined`。两项都已做变异验证。

#### 6.5.6 本轮的门(全部真机 headless、独立临时 profile)

| 门 | 结果 |
|---|---|
| `pnpm test` | **28 文件 / 669 测试** |
| `pnpm run typecheck` | 0 |
| `pnpm run verify:bundle` | OK |
| `pnpm run verify:live` | 17/17 |
| `pnpm run verify:live:fetch` | 16/16 |
| `pnpm run verify:real` | 40/40 |
| `pnpm run verify:live:quality` | 24/24 |
| `pnpm run verify:live:aspect` | 24/24 |
| `pnpm run verify:deepseek-web` | 44/44 |

**用户端已于 2026-10-05 08:56:26 重启,修复已在真机生效。**

> ⚠️ **本节早期版本写的是"用户端仍需重启",依据是"监听 19387 的是 PID 6600(21:47 启动),
> 而 bundle 写于 23:55"。这个推理是错的。** 电脑在那之后**关过机**,
> PID 6600 早已不存在,而那条结论**被重复引用了好几轮而没人重查**。
> 当前事实:19387 由 **PID 7560 `DeepSeek Harness`** 持有,起于 **08:56:26**,
> 晚于 00:40:08 的构建。

**而且不是只看时间戳,是发了真实请求确认的:**

```
POST /tabs/open {"url":"about:blank"}  -> HTTP 200  (修好前是确定的 400 bad-url)
POST /tabs/open {"url":""}             -> HTTP 400  bad-url  (放行没有过头)
```

`.probe/verify-newtab-live.mjs` 由此从 **4/11 → 8/11**。剩余 3 个 FAIL 与修复无关:
探针假设进来时只有 2 个标签页、且自己开的标签页始终是选中的,而实测期间
**另一个 agent 会话正在同一个 Host 上连续开标签页**(`tab-15/16/17`),
把"数量 +1""选中的就是刚开的""没留下痕迹"三条断言都破坏了。

> **方法论:不要把一个进程句柄当成"用户做了什么"的证据。**
> 判断"修复有没有生效"要问**当前**状态,并且**发一个真实请求**去证明,
> 而不是复述几小时前查到的 PID。详见 `docs/HANDOFF-2026-10-05.md` 第 5 节。

### 6.0 现状(上一轮,已构建 + 已同步 + 已验证)

上面 1/2/4 的代码修复**已经完成并构建同步了**,证据见 §11.0。3 的修复也已同步(见 6.2)。
**用户端还需重启 DSH 进程 + Ctrl+F5 才能看到** —— 因为 Host 半的代码在进程内存里。

自测门(全部真机、headless、独立临时 profile):

| 门 | 结果 |
|---|---|
| `pnpm run verify:live:quality` | **24/24**(PSNR 稳定 54.8 dB;见 6.2) |
| `pnpm run verify:live:aspect` | **24/24**(含对照项:旧的 1280×900 配对量出 **+126.95%** 拉伸并判 FAIL) |
| `pnpm run verify:live:tabs` | **48/48**(自建 Chrome,不碰用户 Host;含慢页面竞态、谁抢选中、拒绝项) |
| `pnpm run verify:live:fetch` | 16/16 |
| `pnpm run verify:live` | 17/17 |
| `pnpm run verify:real` | 40/40 |
| `pnpm run verify:deepseek-web` | 44/44(离线) |
| `pnpm run verify:bundle` | OK |
| `pnpm run typecheck` | 0 |
| `pnpm test` | **28 文件 / 669 测试** |

### 6.1 已定位并改好(已构建、已同步、已测)

**根因在 `src/client/panel/live-surface.tsx` 的加宽逻辑:只改了宽,没改高。**

```ts
// 改之前,两处都是这样
const width = layout.width > 0 ? layout.width : Math.round(box.width)
socket.send(liveHello(width, box.height, liveDpr()))
//      ↑ 1280(加宽后)                      ↑ 800(盒子原高)
```

页面被排成 **1280 × 800**,画面再被 `object-fit: fill` 塞进 **564 × 900** 的盒子 —— 1.6:1 硬塞进 0.63:1,**必然拉伸**。而且页面只有 800 高、可滚动内容很少,所以**一往下滚上面的内容就移出取景**,正是症状 4。

**已改成 `layoutViewportFor(box, layoutWidth)`,宽高按同一倍数放大**,保持画面宽高比等于盒子宽高比。

**本轮又修了三个缺陷,都在同一个文件:**

1. **高度守卫只比宽度** —— `lastWidthRef` 只记宽度,所以"宽度不变、只变高"的 resize 全被丢掉
   (纵向拖侧栏、标签条换行、诊断行开关、输入条弹出都是这种)。Host 拿着陈旧高度排版,
   `object-fit: fill` 于是又拉伸。已改成 `lastHelloRef` 同时比宽和高。
2. **加宽效果永远够不到"连续 3 次确认"** —— effect 依赖的是 `contentWidth` 这个**数字**,
   而溢出量不变的页面**每帧报同一个数字**,所以 effect 只跑一次、只数了 1 个样本就停了,
   **加宽实际上从来没有发生过**。已改成依赖 **frame** 本身。
3. **布局宽度只会变宽、不会跟着侧栏走** —— 原来 `width` 一个字段同时承担"页面需要多宽"和
   "实际排多宽"两件事,一旦加宽就锁死。用户把侧栏拖宽后,页面仍按旧的窄宽度排版再被放大 = 糊。
   现在拆成 `required`(单调、防抖,页面已得的空间不收回)和 `width = max(box, required)`
   (双向跟随侧栏,永不窄于盒子)。`MAX_LAYOUT_WIDTH_PX` 只约束"窄面板给页面加宽"的上限,
   **不是盒子的上限**。

回归测试:`tests/layout-width-tracking.test.ts`(9 个)、`tests/viewport-geometry.test.ts`(5 个)。

### 6.2 中文输入为什么"仍然无法使用"

**不是输入条坏了,是它藏在一个 `⌨` 图标后面。**

用户在画面里点击然后打字 —— 画面那层是 `<div>`,**不是可编辑元素,输入法根本起不了组合**。代码 `handleKeyDown` 把按键原样转发给页面,用户看到的就是"打了没反应"。全程没有任何提示。

**刚改成:在画面里点了开始打字,输入条自动弹出来并接管按键。**
- `LiveSurfaceProps.onPrintableKey?: (char: string) => void`(live-surface.tsx)
- `handleKeyDown` 里可打印字符且无 Ctrl/Alt/Meta → `preventDefault()` + 交给 composer,**不转发给页面**
- `panel.tsx` 的 `openComposerWith` 带上字符打开输入条,`composerFocusTick` + effect 聚焦并把光标放到末尾
- `<LiveSurface ... onPrintableKey={openComposerWith} />`

### 6.3 这两条改动的状态

- `tsc --noEmit` 通过,**669 个测试全绿**(28 个文件),其中输入交接有 `tests/input-fidelity.test.tsx`(23)与 `tests/composer-handoff.test.tsx`(11)覆盖
- `lib/` 已构建(`client.js` 295406 B / `index.js` 585831 B)
- **profile 已同步**,三份产物逐字节相同
- 真机验收门全绿(见 6.0 表),且**用户已于 2026-10-05 08:56:26 重启、修复已在真机确认生效**(见 6.5 末)

### 6.4 本轮修掉的两个"检测工具自身的"缺陷

这两个不是用户报的功能 bug,而是**看守 bug 的工具坏了** —— 危害不比功能 bug 小,因为它们让人误信结果。

**一、验收门每跑一次泄漏一个临时 profile。** `scripts/verify-live-harness.mjs` 的 `stop()` 文档字符串写着
"closes every tab the run opened and deletes the profile",但代码里**根本没有任何删除调用**(`rmSync`/`rm`/`unlink` 一个都没有)。
于是每次跑门都 `mkdtempSync` 出一个新目录且永不回收:`%TEMP%` 下积了 **85 个 `dsh-sidebrowser-runtime-*`,约 1.1 GB**。
已补上 `removeProfile(dir)`:浏览器销毁后再删,带退避重试(Windows 上刚被 kill 的 Chrome 可能还握着句柄),
删不掉时向 stderr 说明而不是静默吞掉。**已用直接证据验证**:同一个路径 `existsSync` 启动后为 `true`、`stop()` 后为 `false`;
连续跑门不再新增目录。85 个陈旧目录已清空,回收 1.1 GB。

**二、`verify:live:quality` 的 PSNR 检查约四次一挂。** 它拿"发出去的 JPEG"和"同页面的无损 PNG"比 PSNR,门槛 37 dB;
实际观测到 **28.0 / 38.0 dB 来回跳**,也就是**骑在门槛上**,约 1/4 的概率失败。根因不在编码器,而在参考帧的取法:
页面是静止的,`grabLosslessFrame` 为了逼它重绘会 `scroll(1)` / `scroll(-1)` 抖动,而它接受的是**抖动过程中到达的第一帧** ——
那帧拍的是**滚动了一行的另一个位置**,拿它去比"静止时的 JPEG",量到的是滚动而不是编码质量。
已改成:先滚开、丢掉产物、再滚回来,**只接受回到原位之后绘制的那一帧**。
修复后 PSNR 稳定在 **54.8 dB**,连跑 4 次不再波动(顺带说明原注释里"50~85 都是 38.0 dB"的结论也是这个缺陷量出来的,已一并更正)。
**一个会随机失败的门,教出来的是"忽略它",比没有门更糟。**

**三、两个 jsdom 测试每跑一次泄漏两个空目录。** `tests/launch.test.ts` 与
`tests/screencast-bridge.test.ts` 都用 `进程 PID` 拼 `userDataDir`
(`dsh-sidebrowser-launch-test-${pid}`),而驱动**在 spawn 之前就会建这个目录**;两个文件里
的 spawn 又都是 mock 的,所以没有任何东西会去删它。每次 `pnpm test` 留两个,累计 **86 个**
(体积是 0,纯属目录条目)。已改成 `mkdtempSync` + `afterEach` 里 `rmSync`。
**验证方式是数数**:跑前 46/44,跑后仍 46/44。这跟第(一)条是同一个病:
**临时目录不会自己消失,而"临时"这个名字会让人以为它会。**

---

## 7. 确认走不通的路(这一节最值钱)

### 7.1 不要再考虑 Electron `<webview>`

完整档案在 `docs/BUILTIN-BROWSER-STUDY.md` 与 `docs/WEBVIEW-CONTROL-STUDY.md`。三条实测:

**(a) 分区写死,三条全灭:**

| 做法 | 结果 |
|---|---|
| 不要租约,自设 `partition="persist:dsh-sidebrowser"` | **拒绝** |
| 不要租约,伪造 `src="about:blank#forged-lease"` + 自有分区 | **拒绝** |
| **拿真租约,只把 partition 换成自己的持久分区** | **拒绝** |
| 对照组:真租约 + 四个契约属性原样 | ✅ 挂上 |

失败形态是**静默的**:`events: []`,不触发 `dom-ready` / `did-fail-load`,不打日志、不抛异常;唯一症状是后续 `getURL()` 抛 "must be attached"。

**(b) `Partitions/` 从不落盘。** 隔离实例跑完是 `entries: []` —— **连主进程自己批给内置浏览器的分区都不写**。所以内置浏览器自己的登录态同样活不过重启。**不要以为我们比它强在登录持久**,我们强的是**同一会话内**稳定。

**(c) 隐藏的 webview 被节流到约 1/11 且关不掉。** 定时器 100→18 次/10s,rAF 2395→209 帧/10s;`executeJavaScript` 隐藏后仍 0.28ms。DSH 把除 `disablePopups` 外的 preference 删干净再写死,里面没有 `backgroundThrottling`,Electron 默认 `true`。

**(d) 能力边界(实测):**

| | |
|---|---|
| `executeJavaScript` | ✅ **主世界**,能读页面自己的 JS 全局、读 DOM、填值、点击、读 `localStorage`、读非 HttpOnly cookie |
| `<webview>.insertText` / `sendInputEvent` | ✅ 走真实编辑管线 |
| HttpOnly cookie | ❌ 读不到也写不了 |
| 跨域 iframe / 跨域 fetch / `window.open` | ❌ |

**用户明确说过不想要两个 tab。** webview 方案已整体撤销,只剩文档。

### 7.2 `Page.startScreencast` 被卡在 30fps

帧率恒定 **29.8~30.5**,与每帧字节数(103→262 KiB,2.5 倍)无关,`--disable-gpu-vsync` / `--disable-frame-rate-limit` / `--run-all-compositor-stages-before-draw` 全无效。`everyNthFrame` **全代码库从未设置**,所以这是 Chrome 自己的节奏,不是我们请求的降采样。

**未决**:30Hz 恰好是 vsync 分频的特征,而我们跑 `--headless=new`(无真实 vsync)。**"有头模式会不会到 60fps"这个实验没做** —— 有头会弹窗口,用户明确禁止。要做只能用 `--window-position=-32000,-32000` 离屏窗口。

注意:**"不是我们造成的"不等于"结构性上限"** —— 这个区分是 client-surface 成员提出来的,当时我的论证有漏洞。

### 7.3 降质量换延迟 —— 数据不支持

| 每帧字节 | fps | 帧间隔中位 | p95 |
|---|---|---|---|
| 103.3 KiB (q=60) | 30.3 | 32.3ms | 47.5 |
| 165.2 KiB (q=85) | 30.5 | 31.6ms | 47.3 |
| 261.8 KiB (q=95) | 29.8 | 31.7ms | 51.7 |

**Host 一个字节都不重编码,编码在 Chrome 侧,质量只花带宽不花 Host CPU。** 反证:**帧更大的轻页面反而更快**(242 KiB → 段3 13.3ms;166 KiB 的重页面 → 24.5ms)。瓶颈是**页面自己的重排**。

quality 现在钳在 **85..100**(实测 85 → 114 KiB / 38.0 dB;90 → 134.4 / 41.4;95 → 170.9 / 47.1)。

### 7.4 中文输入的坐标空间问题,无解

IME 候选窗由**操作系统**画在 DSH 窗口上,光标在**远端页面**里,两者不在同一坐标空间。**中文输入能用,但用户挑候选时看不到字落在哪。**

要根治只能"把输入条挪到远端插入符的投影位置",依赖两个**至今未验证**的前提:

- 客户端测不了(本仓库测试套件第一条规则是"不开 Chrome、不联网")
- driver 没有插入符测量。`input.getBoundingClientRect` 拿的是**整个输入框**不是插入符,要靠镜像克隆技巧,而那正是"隐藏或失焦时量不准"的来源
- **React 受控输入框会不会跟着动** —— 这条已验证**会**跟上

**当前方案(输入条)不依赖任何这些前提,所以能用。不要为了"更完美"替换它。**

### 7.5 不要抢注 `kind: 'browser'`
那是**接管**内置 tab 而非新增,同 kind 同 slot key 会抛错,会让内置 tab 挂掉。

---

## 8. 已排除的假设(附依据)

| 假设 | 结论 | 依据 |
|---|---|---|
| 点击落点偏 | **排除** | **结构性论证**:`pagePoint` 是客户端唯一把指针换算成页面坐标的入口,五个调用点(按下/移动/拖拽刷新/抬起/滚轮)全部传整个 frame,没有第二条路能绕过 `layoutWidth`。另加 5×5 组合扫描(比例 × 画面宽度)全对 |
| 端到端延迟太大 | **排除** | 分四段实测:有道页 22.6ms 中位 / 27.7ms p95,低于人眼察觉阈值(~16ms 是运动察觉下界;点击到光标通常 80–100ms 才明显) |
| 闪烁 = 延迟 | **排除,两件事** | 重页面静止(动画关、主线程空闲)60 秒推 **0 帧**;开动画 1815 帧/60s = 30.25/s,那是真实变化 |
| 插件导航到了错误 URL(`/5`) | **排除** | 代码里只有 `https://chat.deepseek.com/` 一个目标。`chat.deepseek.com/5` 返回 200,是 SPA 兜底路由,会跳 `/sign_in` |
| 长选区被截断导致分流错误 | **排除** | 实测 34 字中文 / 107 字英文,选区完整,分类正确 |
| 长轮询被重启卡住 → 放弃 → 退避阶梯 | **排除** | 用一个会放弃的假客户端跑,放弃次数 **0**,每次往返约 3.0s,远低于 8s 放弃线 |
| 翻译跳 DeepSeek 是竞态 | **排除** | 真凶是客户端默认值 `'youdao'` ≠ Host 的 `'auto'` |
| 有道整句翻译器那条路该用 | **不该用** | 设计上 `auto` 只在单词走词典、整句走 Bing |

---

## 9. 被推翻的结论

1. **"webview 里模型读不到页面,AI解释/翻译/文本视图/`browser_read` 全部失效"** —— 错。`<webview>` 的 `executeJavaScript` **跑在主世界**:枚举该标签所有 script/world 成员只有 `["ariaBrailleRoleDescription","ariaDescription","ariaRoleDescription","executeJavaScript"]`;mock 页自己的 `window.__pageSecret` 读得出来。
2. **"重设视口让渲染器重排导致闪烁"** —— 实测连发 20 次相同 metrics:0 次重排、0 新帧、0 resize 事件,单次 0.26ms。该代码保留为"便宜的防御",**但不是**闪烁的修复。
3. **"帧是设备像素"** —— 只有 `captureScreenshot` 无 clip 的结果是设备像素;screencast 帧和 `metadata.deviceWidth` 都是 **CSS 像素的 `innerWidth`**。
4. **"dpr 变更重启大约 3 秒"** —— 那是 Host 侧责任范围,端到端实测 **5.2 秒**。我曾按 3 秒告诉用户,是错的。
5. **"验证脚本污染了用户的浏览器"** —— 错。脚本本来就都用独立临时 profile;污染来自 `SIDEBROWSER_LIVE=1` 的早期版本。**我纠正过,不要重复这个误判。**
6. **"长轮询期间 Host 会返回 ok:false 导致退避"** —— 错,是**客户端自己 8 秒主动 abort** 把"慢"变成了"坏"。

---

## 10. 全部测量数据

### 10.1 分辨率三层根因(面板 750×658)

| 启动 flag | 页面 dpr | 帧 JPEG SOF | css→px |
|---|---|---|---|
| 无 | 1 | 750×658 | 1.00× |
| `--force-device-scale-factor=1` | 1 | 750×658 | 1.00× |
| `--force-device-scale-factor=2` | 2 | **1500×1316** | **2.00×** |

**顺序也必须对**:emulation 在 `startScreencast` **之后**下发,即使 flag 已加也仍是 750×658。

### 10.2 滚动条与布局视口(有道页,真机)

```
window.innerWidth                 542
documentElement.clientWidth        527
documentElement.scrollWidth        960
cssLayoutViewport.clientWidth     526
devicePixelRatio                  1.5
captureScreenshot 无 clip         813 x 1224  = 542 CSS px   ← 含滚动条
clip = cssLayoutViewport          789 x 1200  = 526 CSS px
```

**帧宽 = `innerWidth`,含滚动条。** 所以 Host 每帧额外报 `x-dsh-layout-width/height` 给客户端做点击映射。客户端优先用它,没有才回退到 `frameExtent / dpr`。

### 10.3 分段延迟(526×800 @1.5 → 789×1200,q=85,联网真实站点)

| 页面 | 帧 | ①输入→CDP | ②页面收到 | ③页面→帧到Host | ④Host→面板画完 | ④a解码 | ④b合成 | **总计** |
|---|---|---|---|---|---|---|---|---|
| 有道词典结果页 | 90 KiB | 3.0 / p95 5.0 | −1.1 | **12.6 / 20.5** | 8.0 / 8.8 | 1.1 | 5.4 | **22.6 / p95 27.7** |
| bing.com | 14 KiB | 3.0 / 8.0 | −1.0 | 11.4 / 19.7 | 3.6 / 3.9 | 0.8 | 1.6 | **17.4 / 25.3** |
| 本地重页面(6000 模糊/阴影行+主线程忙) | 166 KiB | 11.0 / 20.0 | −5.2 | **24.5 / 34.0** | 7.5 / 9.9 | — | — | **37.2 / 46.0** |
| 本地轻页面(同几何) | **242 KiB** | 2.0 / 3.0 | +0.1 | 13.3 / 18.5 | 8.4 / 10.6 | — | — | **25.2 / 28.5** |

**读法警告:四段不能相加。** 段 2 中位数是负数 —— `Input.dispatchMouseEvent` 要等 Chrome 把事件派发进渲染器**并且 handler 跑完**才返回,所以"页面收到"落在段 1 里面。正确读法是 `①+②`,然后 ③④。

**这个 Chrome 不发 `metadata.timestamp`**(实测 892 帧全无),所以段 3 只能以"帧到达 Host"为界,里面混着重排+栅格化+编码+CDP。编码开销用单独受控实验回答(见 7.3)。

### 10.4 闪跳判据(无操作 60 秒)

| 页面 | 推帧 |
|---|---|
| 轻页面,静止 | **0** |
| 重页面,**动画关**,主线程空闲 | **0** |
| 重页面,动画开+主线程忙 | 1815(**30.25/s**) |

尺寸抖动(±3px @4Hz)60 秒:21 次真实尺寸变化 → 21 次重排,**一次不多**;源和视口始终没被交还。

### 10.5 dpr 变更重启的时间线

```
t= 1042ms  200  roundTrip   22ms  viewport @1   ← 带 dpr=2 的那个请求
t= 4093ms  204  roundTrip 3025ms
t= 7100ms  204  roundTrip 3007ms
t=10104ms  204  roundTrip 3004ms
t=10242ms  200  roundTrip  138ms  frame#2 @2   ← 新尺寸的画面
Host:重启 7101 开始 → 10199 结束,新流 10201 起来
```

**总计 5.2 秒**(两次独立运行 5.17–5.20)。构成:面板宣布 dpr 最多 3s + 重启 3.1s + 传输 0.14s。

### 10.6 cookie 的 HttpOnly 实测(只读,不看值)

| 站点 | 凭证 cookie | HttpOnly | 能不能注入进 webview |
|---|---|---|---|
| **chat.deepseek.com** | **`ds_session_id`** | **true** | ❌ |
| cn.bing.com / www.bing.com | `_C_Auth` | **false** | ✅ |
| .baidu.com | `BIDUPSID` / `H_PS_PSSID` | **false** | ✅ |
| dict.youdao.com | 无(词典不需要登录) | — | 不需要 |

**读走浏览器级 API 是可以的**(HttpOnly 也读得到),**写进 webview 不行**(页面 JS 写不了 HttpOnly)。

### 10.7 IME 提交序列(真 Chrome 实测)

| 动作 | 页面收到 | 字段结果 |
|---|---|---|
| `imeSetComposition "n"` | compositionstart → compositionupdate → input | 有字 |
| 连续更新 | 每次一次 compositionupdate + input | 有字 |
| **提交**(空 composition + `insertText`) | compositionend → 非组合态 input | **"你好"** |
| **取消**(空 composition,后面什么都不发) | compositionend,组合字被丢弃 | **空** |

`selectionStart/End` **每次都必填**,省略是参数错误。

**React 受控输入框**(React 18 UMD 真页面):
```
composing     {"dom":"你好","state":"你好","log":["change:你好"]}
after commit  {"dom":"你好","state":"你好"}
```

---

## 11. 没做的事(按优先级)

### P0 — 构建并同步

### P0 — 构建并同步 ✅ 已完成(本轮)

```
pnpm run typecheck && pnpm test && pnpm run build
pwsh -File scripts/install-local.ps1 -SyncOnly
```

全部做过:typecheck 0、669 测试绿、build 成功、`-SyncOnly` 纯复制(不建 junction、不弹窗)已把
`lib/` 写进 profile。已逐字节核对 repo 与 profile 的三份产物完全一致(`lib/client.js` 295406 字节、
`lib/index.js` 585831 字节、`lib/style.css` 12680 字节),且 `lib/` 比所有 `src/` 文件都新。

**用户端最后一公里:重启 DSH 进程 + Ctrl+F5。** Host 半的代码在进程内存里,刷新页面换不掉。
19387 端口就是这个会话本身,所以重启只能用户自己做。

### P0 — 给 6.1 / 6.2 的修复补测试 ✅ 已完成

- `layoutViewportFor` 比例守恒 —— `tests/viewport-geometry.test.ts`
- 高度守卫(只比宽度会丢高度变化)—— 同文件
- 布局宽度双向跟随侧栏 + 防抖 latch —— `tests/layout-width-tracking.test.ts`(9 个)
- 输入条交接:可打印字符开 composer、焦点、Shift+Enter —— `tests/composer-handoff.test.tsx`(11 个)

### P0 — 验证面板自报

`GET /api/sidebrowser/client-report-state` 现在还返回**旧构建**的报告。路由是通的(手写 POST 能粘住),
但**用户 profile 里的客户端还是 17:52 的旧版**,所以看不到新字段。同步 + 重启后应能验证。

面板自报里现在有的字段:`build` `phase` `error` `liveTransport` `liveState` `liveFrameCount` `liveFrameWidth/Height` `viewportBoxWidth/Height` `dpr` `frameIntervalMeanMs/P95Ms/Samples` `framePaint` `frameFps` `docVisibility` `docHasFocus` `windowOccluded`(恒 null,诚实) `lastReportOk` `pollTimeline`(16 样本)`pollBackoff`

诊断行格式:
```
build … · phase … · frame #N …b · poll … · live poll/live N frames WxH · paint mean/p95ms dec … Nfps · visible
```

### P1 — 翻译引擎下拉框 ✅ 已确认无需处理

实测 `GET /api/sidebrowser/config` 返回 `translationEngine: "auto"`,**用户存的已经是 auto,不是 youdao**。
这条可以划掉。

### P1 — 翻译跳转后要不要自动切标签 ⏳ 本轮决定:要

`window.open` / `target=_blank` 打开的新标签会被创建并 adopt,但**不会自动选中**,用户看不到,
会以为点击没反应。**决定:自动选中新标签**(点击开了标签却什么都不显示,是 bug 不是偏好)。
根因位置:`src/browser/driver.ts:1314` 新标签一律 `selected: false`,而 `:1340` 只在"当前选中项失效"
时才改选。硬约束:不能破坏 `4ed452b`("并发刷新不得劫持已选标签")。

### P1 — 收养的弹窗不应抢选中(症状 4b,本轮已修)

这是上一条的**反面**,两条必须一起解,否则会互相打架:

- `open()`(驱动自己开的标签)→ **应该**选中。"点击开了标签却什么都不显示"是 bug。
- `refreshTargets()` 收养的页面弹窗(`window.open`、`target=_blank`、CDP 注入的弹窗)→ 
  **不应该**抢走用户正在看的画面。实测:CDP 注入的弹窗在 **≤2 s 内**把画面从 `tab-25` 抢走,
  这就是用户说的"我随便改一个标签页的网址,所有的页面就会跟着改"。

现在的代码对两者**用同一条路径**(`added` 非空且 `hadSelection` 就自动选中),
所以 `autoSelectNewTabs` 这个开关一关就把两者的行为一起关掉,无法只修一半。

**用户已定的语义**:页面自己弹的**不**切,用户点链接的**切**。

**实际解法**见 §6.5.3(b):两条报告在 CDP 线上是同一个事件(`Target.getTargets` 没有
"这是不是人点的"字段),所以驱动用**自己刚刚有没有送过输入**补上这个缺失的事实——
`USER_GESTURE_WINDOW_MS = 2_500` 的手势窗口。`open()` 依旧直接设置 `selectedTabId`,
`refreshTargets` 只在"有旧选中 + 本快照确实新增了 + 输入刚发生"时才移动选中。

**排除项的取舍**(这是本节唯一有争议的地方,写在代码注释里):
指针移动/hover、滚轮、`keyUp`、单独修饰键、未提交的 composition 都**不算**手势。
前两项尤其关键——它们是页面在用户只是"看着"它时持续收到的输入,算进去窗口就永远开着,
定时弹窗会永远像用户点出来的。代价:**靠滚轮触发的弹窗不会被跟随**,这是刻意的,
滚轮不产生导航意图。§6.5.3(b) 的注释逐条写了理由。

### P2 — `verify:live:quality` 会抖

观察到两次 23/24,重跑和连跑 5 次都是 24/24,**始终没抓到是哪一项**。一个会抖的验收门会训练人忽略红色。要么找出那一项,要么让它失败时更醒目。

### P2 — `.probe/` 里的 17 MB 与残留

`.probe/live-runtime.json` 约 17 MB(已 gitignore)。另有 60+ 个历史探针脚本,
其中 `.probe/verify-newtab-live.mjs` 是本轮新增的、**有保留价值**(它是唯一覆盖
`+ 新标签页` 真机行为的检查,`scripts/verify-real-browser.mjs` 里没有),**已提升为正式门
`scripts/verify-live-tabs.mjs`(`pnpm run verify:live:tabs`)**。

### P2 — 有头 vs 无头的 30fps 实验

见 7.2。只能用离屏窗口做(`--window-position=-32000,-32000`)。

### P2 — 客户端防抖常量

`MAX_LAYOUT_WIDTH_PX = 1280` 现在是**常量不是设置项**(加设置项需要 Host schema 字段)。如果要可调,需要 host-gateway 加字段。

### P2 — `COMPOSER_MIRROR_DEBOUNCE_MS = 220` 是拍的

输入条实时镜像的防抖值。没有测量依据,是从"一次输入停顿"的常见量级取的。
如果用户觉得页面跟得慢就调小,觉得消息太密就调大。

---

## 12. 和用户协作的约定

1. **任何会在屏幕上弹窗口的实验,先问。** 有头模式、`SIDEBROWSER_HEADLESS=0` 都会弹。一次差点连带弄掉用户自己的浏览器(Host 报 `attached: false`,插件 Chrome 被连带结束)。**现在对所有成员有硬禁令。**
2. **验证脚本必须用独立临时 profile**(`mkdtempSync(join(tmpdir(), 'dsh-xxx-'))`),结束时关掉自己开的每个标签,**并且真的把它删掉**。这次积了 **607 个临时目录**和一堆探针 Chrome,已清过一次;本轮又发现 harness 的 `stop()` 从来没删过 profile,再积了 85 个 / 1.1 GB,已修掉并清理(见 §6.4)。"临时"目录不会自己消失——不写删除调用,它就是一个永久目录。
3. **不要只在自己的 harness 里验。** 本仓库测试套件第一条规则是"不开 Chrome、不联网",所以客户端的 669 个测试**证明不了任何关于真实世界的事**。这次有三次"测试全绿但功能是坏的"。
4. **用户会忘记重载客户端。** 已连续三次把我们已修好的 bug 报回来。已加"Host 更新而客户端没更新"的提示(但那条本身也要新客户端才生效)。
5. **用户对面板 clutter 敏感。** 两次明确要求删东西。诊断行因此收进 `i` 按钮;IME 候选窗的坐标空间说明挂到 tooltip 而不是常驻文字。

---

## 13. 队友在这轮里做了什么

五名成员,分两批。下面记的是**他们发现而我没找到的东西**,不是他们做完的事(那在 git 里)。

**host-stream**(Host CDP 层)
- 证明模糊是**三层根因**,其中"Chrome 在 `startScreencast` 那一刻定死帧尺寸"最阴险,输出上看不出来
- 发现 cap 上限 4000 会真的咬下去,产出比面板设备像素还小的帧
- 发现 `selectionEnd` 的钳制我写错了(拿 start 当上限,"选中两个字"会变成一个光标)
- 发现 `ScreencastBridge.stop()` 不 await,换源时新旧命令赛跑,**两条都成功、不报错**,表现是一帧都收不到
- 量出重启的真实成本构成,并把 2594ms 更新为端到端 2954ms

**host-gateway**(网关与路由)
- 找出闪烁的真凶是**停止决策用了客户端节奏**,并把旧注释从"这是关键修复"改成"这是便宜的防御,不是修复"
- 发现"重启期间被放弃的轮询"被当成 departure,那个放大器把 3 秒变成十几秒
- 找出翻译跳 DeepSeek 的触发点在我自己加的 `surfaces.tsx` 挂载导航
- 推翻我"长轮询失败导致退避"的假设,量出真实原因是**客户端 8 秒主动 abort**
- **拒绝加一个假的写配置路由**,并查到真正的 API 是 `ctx.remote.settings.update`;还引用了已发布插件 `dsh-client-ui-agent-preset` 的实际用法作为证据

**client-surface**(客户端)
- **推翻我"面板能捕获 `compositionstart`"的前提** —— 面板不是可编辑元素,IME 起不了组合
- **推翻他自己在上一轮"IME 监听已就位"的表述**:那批测试派发的是合成事件,只证明监听路径
- 指出 `pageExtent` 的单位 bug(设备像素当 CSS 像素),并发现**他自己有两个测试在编码这个 bug**
- 找出我的"光标搭在帧上"方案错了(帧可能几秒不出一张),改成跟输入往返
- 找出 `sendReport` 静默失败:effect 里 `void …catch()` 让"拒绝"和"没发"长得一模一样
- 修掉两个我没要求的边界:`useRef` 写在 effect 里;`viewport` 消息带 0 时白等 250ms
- 对我"去检查范围外边界"的赞美做了我认为更准确的修正:**在小东西上很便宜,在大子系统上不免费;而且这些 bug 不是靠更仔细地读发现的,是靠推**

**deepseek-web**(AI解释 / 翻译)
- 实测有道 `?key=` 是死的(只渲染官网首页),新 URL 出完整词条
- 实测 React 受控输入框**会**跟上
- 实测粘贴**本来就是通的**,推翻了自己上一轮"客户端修不了"的结论
- 找到翻译跳 DeepSeek 的真凶是默认值不一致,以及 `selection.ts` 里漂移了的分类器

**native-embed**(webview 调研)
- **推翻了自己上一份报告**("webview 里模型全部失效"),并把推理错误写进文档
- 指出 `executeJavaScript` 不是 isolated world,用**枚举标签成员**加**读页面自己的 JS 全局**两条证据定死
- 三条分区实验把唯一的硬阻断从推测变成实测事实
- 发现 `Partitions/` 从不落盘,并据此指出**内置浏览器自己的登录态也活不过重启**

---

## 14. 命令速查

```bash
# 开发
pnpm run typecheck
pnpm test
pnpm run build

# 装机(改完必做,否则用户看不到)
pwsh -File scripts/install-local.ps1 -SyncOnly
# 之后:完全退出 DSH 再打开,Web GUI 刷新页面

# 真浏览器验收门
pnpm run verify:live:quality      # 不闪 + 不糊,24 项,退出码非 0 = 回归
pnpm run verify:live:aspect       # 比例不拉伸,24 项(含对照项)
pnpm run verify:live:tabs         # 标签页:+ 新标签页 / 重复 / 谁抢选中,48 项
pnpm run verify:live:fetch        # 长轮询通路,16 项
node --experimental-transform-types scripts/verify-live-socket.mjs   # WebSocket 通路,17 项
pnpm run verify:real              # 驱动插件工具的端到端,40 项
pnpm run verify:deepseek-web      # 44 项;加 SIDEBROWSER_LIVE=1 跑真实站点 → 50 项
pnpm run verify:live:latency      # 分段延迟,约 6 分钟;SIDEBROWSER_LIVE=1 才打真实站点
pnpm run verify:live:flicker      # 闪烁测量,约 6 分钟

# 诊断:找到插件 Chrome 的调试端口
Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
  Where-Object { $_.CommandLine -match 'dsh-sidebrowser-18002' -and $_.CommandLine -match '--remote-debugging-port=(\d+)' }

# 读面板自报(必须带 Origin,否则 403)
Invoke-RestMethod -Uri 'http://127.0.0.1:19387/api/sidebrowser/client-report-state' -Headers @{ Origin='http://127.0.0.1:19387' }
```

一次性探针(已清理):`scripts/_probe-viewport.mjs`、`scripts/_probe-frame-size.mjs`、`scripts/_probe-cookies.mjs` 本轮已删除。
`scripts/` 现在只剩真正的验收门。`.probe/` 下还有一批历史探针与截图,已被 `.gitignore` 忽略(第 30 行),不进版本库。

---

## 15. 文档索引

| 文件 | 内容 |
|---|---|
| `docs/LIVE-VIEW.md` | 实时画面架构、双传输层的原因、模糊与闪烁的完整技术记录 |
| `docs/RUNTIME-FINDINGS.md` | 分段延迟、帧质量扫描、闪烁判据,**含"未能复现"一节** |
| `docs/VERIFICATION.md` | **验过什么 / 只断言过什么 / 已知不是真的**三张表 + "还没试过什么"。README 里说:任何结论都不要直接信,先读它 |
| `docs/BUILTIN-BROWSER-STUDY.md` | DSH 内置浏览器实现,以及分区三灭的实测 |
| `docs/WEBVIEW-CONTROL-STUDY.md` | 同上,侧重能力边界与隐藏节流 |
| `docs/DSH-PLUGIN-SPEC.md` | 插件整体规格(重构前写的,部分已过时) |
| `INSTALL-LOCAL.md` | 怎么把构建产物装进 profile |
| `README.md` / `README.zh.md` | 用户文档(部分段落需随本轮修复更新) |
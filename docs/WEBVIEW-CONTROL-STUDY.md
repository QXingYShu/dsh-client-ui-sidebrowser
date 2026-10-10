# 为什么我们不用 `<webview>`——真机验证档案

> **这份文档的用途:归档「用 Electron `<webview>` 做一个原生内嵌浏览器标签页」这条路,已经被实测走通到哪一步、又死在哪一步。**
> **将来任何人再提这个方案,请先读这份文档,再决定要不要重做实验。**
>
> ---
>
> ## 0. 一页结论
>
> | 问题 | 实测结论 |
> |---|---|
> | 第三方插件能拿到 guest 租约吗? | ✅ **能**,主进程直接给了 |
> | `<webview>` 能渲染出东西吗? | ✅ 能,截图自证 |
> | 模型能操控它吗? | ✅ **能,而且很快**(`executeJavaScript` 往返 0.17–0.28 ms) |
> | 能自己指定一个持久化的 `persist:` 分区吗? | ❌ **不能,三种绕法全被主进程静默拒绝** |
> | 它的登录态能跨重启保留吗? | ❌ **不能**,而且**主进程自己批的分区也从不落盘** |
> | 面板收起、guest 被隐藏后还能用吗? | ⚠️ **能操控,但页面自己的定时器被节流到约 1/11,且关不掉** |
> | **最终结论** | **不做。** 原生渲染是唯一优势,代价是丢掉「模型在你看不见时继续工作」——而那正是我们已经拥有的能力 |
>
> ---
>
> ## 0.1 ⚠️ 最重要的一条事实,不要记错
>
> **`@deepseek-ai/dsh-client-ui-sidebar-browser`(DSH 自带的那个浏览器标签页)自己的登录态,同样活不过一次重启。**
>
> 这不是推测,是磁盘实证:跑完一个完整会话后,
> `%APPDATA%\@deepseek-ai\dsh-desktop\Partitions\` 里**只有 `dsh-platform-<sha256>`(Platform 登录分区)**,
> **连主进程自己批给内置浏览器的那个 `dsh-sidebar-browser-<uuid>` 都不存在**——它连写都不写。
>
> 所以**不要以为我们在「登录持久」上比内置浏览器强**。我们的优势是窄得多、也可靠得多的那一条:
> **我们在同一个 DSH 会话内登录稳定不丢**(Chrome 的持久化 profile 目录 `%TEMP%\dsh-sidebrowser-<USER>`),
> 内置浏览器连这个都没有。
>
> 原始证据见 §2.3。

---

> 最初的问题是:**用户问「能不能在 webview 里面加入一些接口,保存登录数据、自动登录,也能让模型操控?」**
>
> 答案分两半:
> - **「让模型操控」——能,而且比最早那份调研里写的乐观得多。** 早先有一版报告说 webview 里模型读不到页面,那是错的,已实测推翻(见 §3)。
> - **「保存登录数据/自动登录」——不能,而且是硬的。** 已用三种绕法逐条实测(见 §2)。
>
> 全部结论来自**真机实测**:独立启动一个 DSH 桌面实例(`--user-data-dir` 隔离 + 独立调试端口),在真实的 `dsh-app://app` 渲染进程里向真实主进程要租约、真实挂载 `<webview>`、真实加载本地 mock 页面。**没有碰 DeepSeek / Bing / 任何账号。**
>
> 探测脚本(gitignored,可复现):
> - `.probe/webview-lease-probe.mjs` —— 租约 + 渲染 + `executeJavaScript` 能力表 + 往返耗时
> - `.probe/partition-probe.mjs` —— 分区绕法三连测 + 磁盘落盘检查
> - `.probe/hidden-webview-probe.mjs` —— 隐藏状态下的节流实测
> - 截图:`.probe/out/webview-probe.png`
>
> 复现:`ELECTRON_RUN_AS_NODE=1` 必须在子进程里去掉,否则 Electron 二进制会当成纯 Node 跑并拒掉所有 Electron 开关(报 `bad option`)。

---

## 1. 能力速览

| 能力 | 实测 | 一句话 |
|---|---|---|
| 模型读页面 | ✅ 能 | 0.17–0.28 ms 一次 `executeJavaScript` |
| 模型往输入框打字 | ✅ 能 | `insertText` / `sendInputEvent`,**页面自己的处理器都会收到** |
| 模型点按钮 | ✅ 能 | `element.click()`,页面自己的 handler 正常执行 |
| 模型知道 URL / 标题 | ✅ 能 | `getURL()` / `getTitle()` 跨域也可读 |
| 模型后退/前进 | ✅ 能 | 原生方法 |
| **保存登录数据(跨重启)** | ❌ **不能** | 见 §2,三种绕法全灭 |
| 模型直接读登录 cookie | ❌ 不能 | **HttpOnly 实测读不到**;非 HttpOnly 的能读 |
| 跨域 iframe | ❌ 不能 | 同源策略,和 CDP 一样(不是差距) |
| 网络请求 / 响应体 / 控制台 | ❌ 不能 | 没有 CDP 的 Network / Runtime 域 |
| **面板收起后继续工作** | ⚠️ **部分** | 操控正常,**页面自己的定时器慢约 11 倍**,见 §4 |

---

## 2. 租约与分区:能拿到租约,但**改不动分区**(这条最关键)

上一份报告是从打包代码里读出来的,没人真跑过。这次实测:

```
✓ typeof dshDesktop            = "object"
✓ bridge members               = ["acquire","onOpenRequested","release"]
✓ acquire() → {"lease":"743d2612-…","partition":"dsh-sidebar-browser-7874a550-…"}
```

**一个从来没被主进程见过的第三方插件代码,直接调 `globalThis.dshDesktop.browser.acquire()`,主进程就把租约给了。** 没有白名单,没有包名校验——`will-attach-webview` 校验的是**租约**,不是**调用者身份**。

按原型代码原样设置四个契约属性并挂载:

```
✓ guest events after attach = ["did-start-loading","did-navigate","dom-ready","did-stop-loading"]
✓ URL at dom-ready          = "about:blank#743d2612-…"
```

**主进程认了,没有 `preventDefault`,guest 正常起来了。** 加载页面后:

```
✓ getURL/getTitle = {"url":"http://127.0.0.1:5202/","title":"Mock Page"}
```

### 2.1 能不能自己指定一个持久化分区?——**不能,三种绕法全灭**

这是整条路线唯一真正致命的地方,所以必须实测而不是读代码。`.probe/partition-probe.mjs` 一次跑了四种情况,每种都真去加载一个本地页面,看有没有真的挂上去:

| | 做法 | 结果 |
|---|---|---|
| **A** | 不要租约,自己设 `partition="persist:dsh-sidebrowser"`,`src` 直接给真实网址 | **拒绝** |
| **B** | 不要租约,伪造 `src="about:blank#forged-lease"`,自己的 persist 分区 | **拒绝** |
| **C** | **拿了真租约**,只把 partition 换成自己的 persist 分区 | **拒绝** |
| **D** | 对照组:真租约 + 四个契约属性原样 | **挂上了** |

A/B/C 的表现一模一样:

```
events : []
getURL(): THREW:Error: The WebView must be attached to the DOM and the dom-ready
                event emitted before this method can be called.
```

> ### ⚠️ 这是**静默失败**,请记住这个形态
>
> **一个被拒绝的 `<webview>`:元素在 DOM 里,但 guest 从来没起来。不触发 `dom-ready`,不触发 `did-fail-load`,不打任何日志,不抛任何异常。**
> 唯一的症状是后续调用 `getURL()` / `loadURL()` 抛上面那句 "must be attached"。
>
> 如果只按「有没有报错」来判断,这类失败会被当成「页面打不开」,然后浪费很久去查网络、查地址、查证书。**任何基于 `<webview>` 的实现,都必须把「guest 是否 attach 成功」当作一个要显式检测的状态,而不是假定它成功了。**

**C 这一条最关键:** 租约是真的,只把分区换成自己的持久化分区,立刻就死。所以这**不是「必须有租约」的问题,是分区由主进程钉死,客户端一个字节都改不了**——主进程在 `will-attach-webview` 里先删掉除 `disablePopups` 外的所有 preference,再写回一份固定对象,`partition` 必为它批准的那个;而 `acquire()` 也不接受任何分区参数。

### 2.2 磁盘实证:`Partitions/` 里**连主进程自己批的分区都没有**

隔离实例跑完一个完整会话(取租约 → 挂载 → 加载 → 释放)之后:

```
C:\...\Temp\dsh-partition-probe-XXXX\Partitions
entries: []
"persist:dsh-sidebrowser" present: false
any dsh-sidebar-browser-* : 0
```

**目录是空的。** 连主进程自己批给内置浏览器、并且被正常批准过的那个分区,全程一个字节都没落盘。

> 这比「分区是内存的、重启后认不出来」更强:它是**连写都不写**。
> 配合 Electron 官方语义(分区名没有 `persist:` 前缀 = 内存 session),结论是**内置浏览器的登录态必然活不过一次 DSH 重启**。
> ⚠️ 再强调一次 §0.1:**不要以为我们在登录持久上比它强。我们强的是「同一个会话内稳定」,不是「跨重启」。**

---

## 3. `executeJavaScript` 到底在哪个 world?——**页面的主世界**

这一点是整份报告的支点,所以不是读文档、而是**用行为判定的**:

mock 页面自己的 `<script>` 里挂了 `window.__pageSecret = 'PAGE-SECRET-VALUE'`。如果 `executeJavaScript` 跑在 isolated world,这个页面全局是不可见的:

```
pageSecret = PAGE-SECRET-VALUE      ← 看得到页面自己的 JS 全局 ⇒ 主世界
```

**顺便纠正一个流传很广的说法:「Electron 的 `executeJavaScript` 默认跑在 isolated world」是不对的。** 官方文档对 `<webview>.executeJavaScript` 的原话是 "Evaluates `code` in page";isolated world 的 API 是**另一个名字**(`executeJavaScriptInIsolatedWorld`),而且**`<webview>` 标签压根没有暴露它**。实测枚举了这个标签上所有带 script/world 字样的成员:

```
any *script*/world* members on the tag = ["ariaBrailleRoleDescription","ariaDescription","ariaRoleDescription","executeJavaScript"]
```

只有 `executeJavaScript`。`typeof el.executeJavaScriptInMainWorld` = `undefined`。

> 实际影响:**我们能直接操作页面自己的 JS 环境**——包括它的 `window`、它的框架、它的全局变量。这比"只能改 DOM"强得多。

---

## 4. 实测能力表(mock 页,逐条执行)

| 能力 | 实测结果 | 含义 |
|---|---|---|
| `document.body.innerText` | ✅ `Mock Page LEAD-TEXT-MARKER Go IDLE` | `browser_read` 的核心,可用 |
| `window.__pageSecret`(页面全局) | ✅ `PAGE-SECRET-VALUE` | 主世界,页面 JS 环境可见 |
| 同源元素 `getElementById` | ✅ `LEAD-TEXT-MARKER` | 选择器操作可用 |
| `localStorage.getItem` | ✅ `LOCALSTORAGE-VALUE` | 能读写页面 localStorage |
| `document.cookie` | ✅ `plain=VISIBLE-COOKIE-VALUE` | **非 HttpOnly 的能读** |
| HttpOnly cookie 是否泄露 | ✅ **`false`** | **HttpOnly 一律读不到(确定答案)** |
| 填值 + 触发 `input`/`change` | ✅ `INPUT-EVENT:TYPED-VALUE` | **页面自己的监听器收到了** |
| `element.click()` | ✅ `CLICKED:TYPED-VALUE` | **页面自己的 handler 读到了我们填的值** |
| `<webview>.insertText('…')` | ✅ 追加,且 `shadow=…INSERT-TEXT-VALUE` | **走真实编辑管线,页面事件照常触发** |
| `<webview>.sendInputEvent({type:'char'})` | ✅ 追加 `Z`,`shadow=…Z` | **可以发真实输入事件**,不只改 DOM |
| 跨域 iframe 的 `contentDocument` | ❌ `BLOCKED: TypeError` | 同源策略,普通浏览器也一样 |
| `window.open` | ❌ `NULL` | 主进程 deny 并转成插件事件(设计如此) |
| 跨域 `fetch` | ❌ `REJECTED: TypeError` | CORS,正常 |

**截图自证**(`.probe/out/webview-probe.png`):真实渲染进程里内嵌的 webview,显示 mock 页面,输入框里是 `TYPED-VALUE`——**正是 `executeJavaScript` 写进去、并且被页面自己的 handler 回读过的那个值**。

### 往返成本(同一台机器,20 次取平均)

| 操作 | 耗时 |
|---|---|
| 读 DOM | **0.17 ms** |
| 聚焦 + 填值 + 触发事件 | **0.17 ms** |
| 点击 | **0.17 ms** |
| `insertText` | **0.01 ms** |

对照本插件 CDP tab 的实测值(点击→成帧 **12 ms**,`docs/LIVE-VIEW.md` §8),**快约 70 倍**。而且这是往返裸 IPC,不涉及一次重新绘制。

---

## 5. 那"保存登录数据 / 自动登录"到底为什么不行?

比上一份报告说得更准确一点:**不是我们读不到 cookie,而是那个分区本身活不过一次重启。**

- 实测拿到的分区名是 `dsh-sidebar-browser-<随机 UUID>`,**没有 `persist:` 前缀**。Electron 官方定义:没有 `persist:` 就是**内存 session**。
- 更关键的是**每次应用启动都是一个新的随机 UUID**(`DesktopBrowserGuests` 的分区表是实例字段,进程启动时重建)。所以就算它落在磁盘上,下次也认不出来。
- 磁盘实证:`%APPDATA%\@deepseek-ai\dsh-desktop\Partitions\` 里只有 `dsh-platform-*`,**没有任何 `dsh-sidebar-browser-*` 目录**。

## 5. 那「保存登录数据 / 自动登录」到底为什么不行?

比「我们读不到 cookie」更准确的说法是:**那个分区本身活不过一次重启,而且改不动。**

- 实测拿到的分区名是 `dsh-sidebar-browser-<随机 UUID>`,**没有 `persist:` 前缀**。Electron 官方定义:没有 `persist:` 就是**内存 session**。
- **每次应用启动都是一个全新的随机 UUID**(分区表是实例字段,进程启动时重建)。
- 磁盘实证:隔离实例的 `Partitions/` 目录跑完之后**是空的**(§2.2)。
- 而且这条**改不动**:三种绕法全部被主进程静默拒绝(§2.1)。

**唯一的实际影响:用户在 webview 里登录,这次开着 DSH 期间有效,重启后要重登。**

---

## 6. 一个基于 `executeJavaScript` 的控制器,能支撑哪些现有用法?

| 现有用法 | 能不能搬到 webview |
|---|---|
| `browser_read` / 页面文本视图 | ✅ 直接 `innerText` |
| `browser_read` 的表单选择器清单 | ✅ 查询 DOM 即可 |
| AI解释(填输入框 → 回车 → 读回答) | ✅ `insertText` / `sendInputEvent` + 轮询 `innerText` |
| 翻译(同上一套) | ✅ 同上 |
| 选中文本 → 解释 | ✅ `window.getSelection()` 在页面里可直接取 |
| `browser_act` 点击 / 滚动 / 输入 | ✅ `click()` / `scrollIntoView` / `insertText` / `sendInputEvent` |
| 前后翻页、刷新、跳转 | ✅ 原生方法 |

**所以「webview 里做不了 AI 解释」是一个错误结论,本文档已经推翻它。** 真正的否决理由在 §8,不在这张表。

它**做不到**的:

1. **登录态跨重启**——硬阻断(§2.1 / §2.2)。
2. **网络层能力**:读请求/响应、拦截、控制台日志。CDP 的 `Network` / `Runtime` 域一个都没有。
3. **开新标签页**:`window.open` 被主进程 deny 并转成插件事件;CDP 的 `Target.createTarget` 没有对应物。
4. **HttpOnly cookie**:读不到(实测)。
5. **跨域 iframe**:进不去(同源策略,和 CDP 一样,不构成额外差距)。
6. **`browser_screenshot`**:像素本来就在屏幕上,但也就没有「给模型一张截图」这个能力。
7. **面板收起后继续工作**:见 §7。

---

## 7. 面板收起、guest 被隐藏之后还能用吗?(这条决定了「能不能完全替换」)

CDP 那个 Chrome 是**独立进程**,侧栏收不收它都活着——页面、滚动位置、标签页列表全在,模型随时能在你看不见的时候继续干活。`<webview>` 是挂在面板上的,面板没了页面就没了。所以要评估「webview 能不能完全替代 CDP」,必须先测:**guest 被 `display:none` 藏起来 10 秒之后,还能不能被驱动。**

`.probe/hidden-webview-probe.mjs`,页面自带一个 100ms 的 `setInterval` 计数器和一个 `requestAnimationFrame` 循环:

| | 页面自己的定时器 | 页面自己的 rAF | `executeJavaScript` 往返 |
|---|---|---|---|
| **可见** | **100 次 / 10s**(10 Hz) | **2395 帧 / 10s** | 0.24 ms |
| **隐藏(`display:none`)** | **18 次 / 10s**(≈1.8 Hz) | **209 帧 / 10s** | **0.28 ms** |
| **重新显示后** | **100 次 / 10s** | **2345 帧 / 10s** | 0.30 ms |

逐条结论:

1. **`executeJavaScript` 隐藏后还能不能执行并拿到返回值?——能,完全不降级。** 隐藏 10 秒后往返 0.28 ms,和可见时的 0.24 ms 在同一噪声里。隐藏期间实测「填值 + 点击」返回 `CLICKED:HIDDEN-TYPED`。
2. **`loadURL` / 导航能不能走完?——能。** 隐藏期间加载另一个页面,`did-navigate` / `dom-ready` / `did-stop-loading` **三个事件全部照常触发**,`document.title` 正确变成新页面的。
3. **页面自己的定时器和重绘会不会被节流到不可用?——会被节流,但没被冻结。** 定时器从 10 Hz 掉到约 1.8 Hz(Chromium 那个经典的 1 秒钳制),rAF 从约 240/s 掉到约 21/s,**约慢 11 倍**。重新显示后**立刻完全恢复**,不需要刷新。

**而且我们关不掉它。** DSH 的 `will-attach-webview` 把除 `disablePopups` 外的所有 preference 删掉再写回一份固定对象,里面**没有 `backgroundThrottling`**,而 Electron 的默认值是 `true`。所以这不是一个能打开的开关,只能接受。

> ### 这一条的意义
>
> 它**不是**致命的:模型驱动的操作(读 DOM、打字、点击、导航)完全不依赖页面的定时器,隐藏后照常工作,并且往返还是亚毫秒。
>
> 它**是**一个必须如实说明的注意事项:**用户收起侧栏期间,靠页面自己定时器驱动的东西(实时信息流、轮询看板、靠时钟刷新的 SPA)会慢约 11 倍。**

---

## 8. 那「完全替换 CDP」成立吗?——**不成立,但理由要说准**

早期有一版报告写过:「webview 里模型读不到页面,AI解释 / 翻译 / 文本视图 / `browser_read` 全部失效」。**那是错的**,已被 §3–§4 实测推翻:这四项能力全部建立在「读 DOM + 填输入框 + 点按钮」之上,而这三件事 webview 都能做,而且快 70 倍。

所以曾经设想的结论是「两个 tab 并存」。**后来用户明确不要两个,只保留 CDP 那一个。** 逐条对照下来,放弃 webview 的理由不是「它做不了 AI 解释」,而是下面这两条:

### 8.1 决定性的一条:分区写死,登录态必然丢

见 §2.1 / §2.2。三种绕法全被静默拒绝,而且主进程自己批的分区也从不落盘。**这条没有解。**

### 8.2 决定性的一条:丢掉「模型在你看不见时继续工作」

`<webview>` 挂在面板上,面板收起页面就冻结到约 1/11 速度(§7)。而**CDP 的 Chrome 是独立进程,侧栏收不收它都活着**——页面、滚动位置、标签页列表全在。

**这恰恰是 webview 结构上做不到、而我们已经拥有的能力**,也是「AI 解释 / 翻译」这类功能能成立的前提:用户不需要盯着侧栏。

### 8.3 顺带:原生渲染是它**唯一**的优势

`webview` 比我们强的地方只有「光标和点击是真��」。剩下的差距——中文输入、光标形状、输入保真度——正在 CDP 这一侧逐条补掉(见 `docs/RUNTIME-FINDINGS.md`)。

**结论:只保留 CDP 一个标签页,是正确的取舍。**

---

## 9. 如果将来还是要重做这份实验

按「要花多久才能知道结论」排,先做第 2 条:

1. ~~拿租约~~ —— **已验证:能拿。** 不必重测。
2. **绕过分区** —— **已验证:不能,且是静默失败。** 这是唯一致命项,先测它。
3. **隐藏后的节流** —— 已验证:**能被驱动,但页面定时器慢 11 倍且关不掉。**
4. `executeJavaScript` 的能力边界 —— 已验证,见 §3–§4 的逐条表。

复现全部三条:

```bash
node .probe/webview-lease-probe.mjs    # 租约 + 渲染 + executeJavaScript + 耗时
node .probe/partition-probe.mjs         # 分区三连测 + 磁盘落盘检查
node .probe/hidden-webview-probe.mjs    # 隐藏节流
```

脚本会自己起一个隔离的 DSH 桌面实例、用临时 profile、起本地 mock 服务、用完即删,不会碰正在跑的 DSH 或它的 profile。
⚠️ 一个坑:本仓库的 agent 环境带着 `ELECTRON_RUN_AS_NODE=1`,必须在 spawn 时去掉,否则 Electron 二进制会当成纯 Node 跑并对每个 Electron 开关报 `bad option`。

---

## 10. 证据索引

| 结论 | 来源 |
|---|---|
| 租约可被第三方取得 | `.probe/webview-lease-probe.mjs`,实测 `acquire()` 返回 lease + partition |
| webview 真实渲染 | `.probe/out/webview-probe.png`(输入框里是 `TYPED-VALUE`) |
| 主世界执行 | probe §3:`pageSecret = PAGE-SECRET-VALUE` |
| 标签无 isolated-world API | probe §4 成员枚举 + `typeof` 实测 |
| HttpOnly 读不到 | probe §7:`httpOnlyLeaked = false` |
| 打字触发真实事件 | probe §7:`typed`/`clicked`/`insertText`/`sendInputEvent` 四条互相印证 |
| 往返 0.17–0.28 ms | probe §7c,20 次取平均 |
| **分区三连被拒 + 静默失败形态** | **`.probe/partition-probe.mjs`:** `events: []` + `getURL()` 抛 "must be attached" |
| **`Partitions/` 从不落盘** | **`.probe/partition-probe.mjs`:** `entries: []` |
| **隐藏后被节流到 1/11** | **`.probe/hidden-webview-probe.mjs`:** 定时器 100→18 / 10s,rAF 2395→209 / 10s |
| preference 被写死 | `app.asar` `lib/main.js` `DesktopBrowserGuests.bind()` 的 `will-attach-webview` |
| `executeJavaScript` 文档口径 | [Electron `<webview>` 官方文档](https://www.electronjs.org/docs/latest/api/webview-tag) |
| `persist:` 语义 | [Electron `session` 官方文档](https://www.electronjs.org/docs/latest/api/session) |

相关的另一份:[`BUILTIN-BROWSER-STUDY.md`](BUILTIN-BROWSER-STUDY.md) —— 内置浏览器 tab 的实现解剖(租约、tab 注册规则、两种载体的分支)。
| 主世界执行 | probe §3:`pageSecret = PAGE-SECRET-VALUE` |
| 标签无 isolated-world API | probe §4 成员枚举 + `typeof` 实测 |
| HttpOnly 读不到 | probe §7:`httpOnlyLeaked = false` |
| 打字触发真实事件 | probe §7:`typed`/`clicked`/`insertText`/`sendInputEvent` 四条互相印证 |
| 往返 0.17 ms | probe §7c,20 次取平均 |
| 分区是内存且每次启动新 UUID | `docs/BUILTIN-BROWSER-STUDY.md` §1.3 + `%APPDATA%\@deepseek-ai\dsh-desktop\Partitions\` 磁盘实证 |
| `executeJavaScript` 文档口径 | [Electron `<webview>` 官方文档](https://www.electronjs.org/docs/latest/api/webview-tag) |
| `persist:` 语义 | [Electron `session` 官方文档](https://www.electronjs.org/docs/latest/api/session) |

### 复现方式

```bash
node .probe/webview-lease-probe.mjs
```

脚本会自己起一个隔离的 DSH 桌面实例、用临时 profile、起两个本地 mock 服务、用完即删,不会碰你正在跑的 DSH 或它的 profile。
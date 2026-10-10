# 输入法上行链路：候选窗位置正确、文字进不了页面（2026-10-05 第四轮）

共享任务 **task-6**。结论先说：**在忠实复现用户部署的前提下，整条上行链路今天在源码里是通的**，
我没有找到断点。但**用户描述的症状被我按一个具体假设逐字复现出来了**，
而这个假设的成立与否只取决于一件我无法直接读到的事：用户面板里跑的是哪一版客户端。

下文严格区分【实测】与【推断】。

---

## 1. 先说结论

| # | 结论 | 性质 |
|---|---|---|
| A | 长轮询部署下，sink 焦点 → composition 事件 → `POST /live/composition` → 路由 → `driver.setComposition` → `Input.imeSetComposition` → 页面字段，**全链路 20/20 通过** | **实测** |
| B | 把 `api.liveComposition` 拿掉／让它抛错／让它不发请求，**三种改法都产出用户那个症状**：候选窗正常、caret 正常、sink 照样合成、页面**一个字节都没有**、且**零报错** | **实测（变异）** |
| C | Host 今天实际服务的产物（`lib/client.js`，与仓库产物 SHA256 一致）**确实含** `liveComposition` | **实测** |
| D | 因此最可能的解释是：**用户面板里跑的是改动之前的客户端包**（Host 已更新、GUI 页面没刷新） | **推断** |
| E | 用户面板**没有**上报任何 client-report，我无法直接读它的运行时状态 | **实测（读不到）** |

**没有发现断点**这件事本身要说清楚：task-6 的假设是"断点在 sink 之后"。
我把 sink 之后的每一段都单独测了，**它们今天都是好的**。所以要么断点是一段已经修好的旧代码（=D），
要么它在**用户的运行时状态**里而我的干净环境复现不出——而我把最像的几类运行时状态都试了（见 §4），也都不成立。

---

## 2. 直读证据（每一条都可复现）

### 2.1 全链路 20/20 —— `scripts/verify-ime-uplink2.mjs`（新增）

真面板源码经 rolldown 打进真 Chrome，真 gateway，真样式表，**长轮询**（强制 `liveSocketUrl → undefined`，
即 Desktop 外壳的部署形态）。仪器装在面板之外，读的是面板**做了什么**而不是它**说了什么**：

```
=== 0. the panel, the api it was handed, and the instrument ===
    instrument: {"markerRan":true,"wrapper":true,"selfTest":true,"mark":true}
    api shape:  {"before":{"liveComposition":"function","liveInput":"function","liveFrame":"function","onPrototype":true}}

=== 2. a real composition, through the panel's own editing host ===
    composition events the editing host itself produced:
        9551ms  compositionstart   class="keyboardSink"  data=""
        9551ms  compositionupdate  class="keyboardSink"  data="ni"
        9551ms  beforeinput        class="keyboardSink"  data="ni"  isComposing=true
        9552ms  input              class="keyboardSink"  data="ni"  isComposing=true
        9551 POST /live/composition -> 200
        9553 POST /live/composition -> 200
    PREEDIT  page value: "ni"
    COMMIT   page value: "你好"
    COMMIT   composition POST bodies:
        {"t":"ime","update":{"data":"","selectionStart":0,"selectionEnd":0,"phase":"start"},"enter":false}
        {"t":"ime","update":{"data":"ni","selectionStart":2,"selectionEnd":2,"phase":"update"},"enter":false}
        {"t":"ime","update":{"data":"你好","selectionStart":2,"selectionEnd":2,"phase":"update"},"enter":false}
        {"t":"ime","update":{"data":"你好","selectionStart":2,"selectionEnd":2,"phase":"end"},"enter":false}

20/20 checks passed
```

**这直接回答了 task-6 的五个问题**：

1. **sink 有没有发 composition 事件？** 有 —— `compositionstart/update/end` 全部在 `className="keyboardSink"` 上触发（捕获阶段全景监听，非 React 视角）。
2. **panel 有没有收到？** 收到 —— 它把收到的转成了 POST。
3. **POST 发出去没有？状态码？** 发了 **4 条**，**全部 200 `{"ok":true}`**，请求体逐条可见（上面）。
4. **Host 路由与 `driver.setComposition`？** 路由收到（200 ok:true）；驱动被调用（页面变了）。
5. **CDP 到正确 sessionId？页面变了吗？** 变了 —— 字段最终是 `你好`。

### 2.2 变异验证：三种改法都必须变红（这是本任务最重的证据）

仪器先自证（`instrument: markerRan/wrapper/selfTest/mark` 全 true + 每次测量前发一条自测请求
并断言它被记录），然后才允许把"没记录到"当成事实。在此基础上：

| 变异 | 结果 | 页面最终值 |
|---|---|---|
| `<shipped source>` | **20/20 通过** | `你好` |
| `no-method`（api 上没有 `liveComposition`） | **14/20，6 条红** | **`""`（空）** |
| `throws`（`liveComposition` 抛错） | **14/20，6 条红** | **`""`（空）** |
| `no-post`（返回 ok 但不发请求） | **14/20，6 条红** | **`""`（空）** |

三种变异下的共同形态，**与用户原话逐字吻合**：

```
PASS  the press landed on the editing host -> TEXTAREA.keyboardSink
PASS  the editing host produced a compositionstart (the OS reached the sink)
      -> ["focusin@keyboardSink","compositionstart@keyboardSink","compositionupdate@keyboardSink",...]
FAIL  the panel POSTed the composition it had just seen -> posts=0
FAIL  the preedit reached the page field -> ""
FAIL  and the committed text replaced it -> ""
client errors: []       unhandled rejections: []
```

**候选窗正常（sink 有焦点）、caret 正常、sink 照样合成、页面什么都没收到、且一条错误都没有。**
	exttt{no-post} 那条同时是**仪器本身的对照**：它证明这台仪器看得见"合成发生了但没到页面"。

### 2.3 Host 今天实际服务的产物含 `liveComposition`

```
lib 仓库   client.js sha256:205ac194386fb856 len=335768
lib 装机   client.js sha256:205ac194386fb856 len=335768   <- 完全一致
installed client.js: "async liveComposition(update, enter) {" 存在
```

### 2.4 用户面板没有上报（我读不到它的运行时）

`GET /api/sidebrowser/client-report-state` 连续采样 ~48 秒 + 另一轮 ~24 秒：
**唯一出现的 report 是 lead 的探针自报**（`build: "PROBE-COOKIE-ONLY"`、`"LEAD-PROBE-BIG"`、
`"LEAD-COOKIE"`），`reportedAt` 一直不动。面板自己也从不发。

**所以我没有直接读到用户客户端的运行时状态，这一点必须诚实标注。**

---

## 3. 我逐条查过、并且**否定**了的候选（避免下一轮重走）

| 候选 | 怎么查的 | 结果 |
|---|---|---|
| **shell 代理（`dsh-app://`）把请求弄坏了** | 从 `app.asar` 里读出 `forwardWebRequest` 原文：它转发 method/body/headers，只删 `host`/`origin`/`cookie`/`sec-fetch-site`，再把 cookie 换成 Host 的 browser-auth cookie | **实测**：按它发出的**精确形态**打 `/live/composition`，`HTTP 200`、handler 到达。fence 三道信号任一即可通过，代理正好提供 cookie 那道 |
| **fence 拒绝 composition** | 同上，5 种 header 组合逐一实测 | 通过 / 403 与设计一致，**不是断点** |
| **CDP 的 `Input.imeSetComposition` 发错 tab** | 两页两 session，交叉验证 | **实测**：命令是 **session 作用域** 的，与"哪个 tab 在前台"无关。正确 |
| **内容可编辑 / 富文本编辑器（DeepSeek 输入框）收不到** | `<input>` / `<textarea>` / `contenteditable` / `contenteditable + <p>` 四种宿主逐个跑驱动自己的那段序列 | **四种全部拿到 `你好`**，事件序列一致 |
| **合成过程中视口被改（= lead 踩的 `w=900&h=1200`）导致丢字** | 四个场景：静止 / 合成前抖动 / **合成中途连改 4 次宽** / 长合成中途改宽 | **四种全部拿到 `你好`**，`activeElement` 始终是 `box`，没有 blur。**视口变化不破坏合成** |
| **`.catch(() => undefined)` 吞掉了错误** | 直接注入一个会抛的 `liveComposition` | **实测确认它确实吞**：客户端 `errors: []`、`rejections: []`，静默失败。**这是真实存在的设计缺陷**，只是它不是本症状的**当前**成因（因为方法在） |

上一轮 `scripts/verify-ime-uplink.mjs` 我照样跑了：**8/8 通过**，与本轮一致。

---

## 4. 为什么会走到"全绿却没有断点"

我这一轮的**第一个仪器是坏的**，值得记下来：

第一版跑出 `compositionstart=0 composition POSTs=0`，**但同时** `PREEDIT page value: "ni"` 通过了。
页面拿到了字，而我却"什么都没看到"——这两个事实不可能同时为真，
**所以那是仪器坏了，不是面板坏了**。原因是我从不带 `package.json` 的目录里跑，rollup 的
node 解析路径使面板包了一棵**重复的 React/ReactDOM**，于是页面里其实有两个 React 实例。

如果我当时"相信"了那份读数，我就会得出"post 根本没发出去"的结论——**正好是 task-6 让我优先验证的假设**——
然后写一份完全错误的报告。**"仪器没记录到"在仪器自证之前，什么都不是。**
现在仪器先断言 `markerRan / wrapper / selfTest / mark` 全 true，再发一条自测请求并断言被记录，
不通过就直接抛错终止，不允许继续产生"没记录到"的读数。

---

## 5. 修复建议

### 5.1 立即（成本最低、最可能直接解决）

**让用户刷新 GUI 页面**（或在 DSH 里重开侧栏）。Host 侧的产物是对的；客户端包是构建产物，
热更新只覆盖部分改动，旧页面里的旧 bundle 会一直用到刷新为止。

**一个能一锤定音的读法**（我没有这个权限，需要用户配合）：
让用户打开侧栏、点一下页面里的输入框、随便按几个拼音，然后读
`GET /api/sidebrowser/client-report-state` —— 面板每 12 秒自报一次。
- 如果 `report` 仍然是 `null` → 面板没在跑，是更上游的问题；
- 如果 `reportedAt` 在动 → 客户端活着，且 `build` 字段会直接说出它跑的是哪一版。

### 5.2 结构性（不管上面结果如何都该做）

**吞错必须留证。** `panel.tsx` 的

```ts
const sendInOrder = useCallback((send: () => Promise<unknown>): void => {
  inputChainRef.current = inputChainRef.current.then(async () => {
    await send().catch(() => undefined)      // <- 这里
  })
}, [])
```

在**键盘这条路上**把失败完全抹掉了。链路尽头的 `LivePollLoop.sendComposition` 已经做对了
（`void deliver(...).catch(error => this.report({ error: reasonText(error) }))`）——**但面板装了
channel 之后走的是 `sendInOrder`，那条 report 路径根本不到**。
建议：`sendInOrder` 接一个 `onError`，把失败喂给 `setReportProblem`（面板已经有这个 state 和那行诊断）。
这样"输入法键盘静默失灵"以后会自己喊出来，而不是等第四轮人工排查。

**同一类问题的第二处**：`live-surface.tsx:1742` 的 `compositionSender?.(update, false)` —— 没有 sender 时静默丢弃。
至少让它 `report` 一次。

### 5.3 我没有改 `src/`

按 task-6 的写作用域（`.probe/`、`docs/`、`scripts/verify-ime-*.mjs`），
	exttt{src/} 的编辑留给 writer。上面 5.2 的补丁很小，谁拿到 writer 谁改。

---

## 6. 复现方式

```bash
# 全链路（长轮询部署）
node --experimental-transform-types scripts/verify-ime-uplink2.mjs

# 自证：三种改法都必须变红（都应打印 14/20 且 exit 1）
$env:SIDEBROWSER_IME2_MUTATION='no-method'; node --experimental-transform-types scripts/verify-ime-uplink2.mjs
$env:SIDEBROWSER_IME2_MUTATION='throws';    node --experimental-transform-types scripts/verify-ime-uplink2.mjs
$env:SIDEBROWSER_IME2_MUTATION='no-post';   node --experimental-transform-types scripts/verify-ime-uplink2.mjs
```

| 结论 | 脚本 |
|---|---|
| 全链路 + 三种变异 | `scripts/verify-ime-uplink2.mjs` |
| 仪器本体（可 `node --check`） | `.probe/ime-uplink2-instrument.js` |
| 仪器自测（fetch 包装是否真的在记录） | `.probe/ime-uplink2-instrument.mjs` |
| `imeSetComposition` 是否触发 DOM 合成事件 | `.probe/ime-composition-events.mjs` |
| 命令按 session 还是按前台 tab 落地 | `.probe/ime-composition-routing.mjs` |
| 四种编辑宿主 | `.probe/ime-field-types.mjs` |
| 视口变化 vs 合成 | `.probe/ime-resize-race.mjs` |
| shell 代理请求形态 vs fence | `.probe/fence-probe.mjs` |
| shell 代理源码本身 | `.probe/asar-forward.mjs`、`.probe/asar-protocol.mjs` |
| 用户面板自报采样 | `.probe/real-report-watch.mjs` |

---

## 7. 本轮我遵守的安全约束

- **没有**碰过 `%TEMP%\dsh-sidebrowser-18002`（用户登录态）。所有测量都用 `mkdtemp` 私有 profile，
  `finally` 里删自己的。
- **没有**打开过可见窗口（全程 headless）。
- **没有**用侧边栏浏览器 `browser_open` 打开任何页面——一次都没有。
  lead 警告时我立刻读了 `/tabs` 自证：当时只有 `tab-4 (baidu)`，**GUI 标签不是我开的**。
  （我最后一次读时是 `tab-7 (deepseek.com)`，同样不是我操作的。）
- **没有**向用户正在看的页面写入任何合成文字。唯一一次打到生产 Host 的 `/live/composition`
  用的是 `{}`，在 `parseCompositionMessage` 的**第一个检查**就被拒
  （没有 `update` 成员），`driver.setComposition` 根本不可达，**页面未被触碰**。
- 仓库门禁：`npx tsc --noEmit` 干净；`npx vitest run` **34 文件 / 741 测试全绿**。

---

## 8. 诚实边界

- **我没能在用户真实运行的面板上做任何测量。** 上面所有"用户那边"的陈述都是对**部署形态**的复现，
  不是对**用户进程**的观测。§5.1 那个读法是目前唯一能直接落地到用户进程的手段。
- `no-method` 假设**成立性**我无法正面证实（我没读到用户 bundle）；我能证实的是
  **它一旦成立就精确产出用户描述的症状**，以及**它的两个前提（Host 产物含该方法；旧客户端不含）
  在产物层面都成立**。这是"最可能"，不是"已证实"。
- `/live/frame` 的 `w`/`h` 会改共享页面视口、且无恢复机制——**我确认了这条机制存在**（`handleFramePoll`
  每次请求都调 `applyViewport`），但**它不是本症状的成因**：§3 的视口抖动实测四种场景全部正常。
  作为独立缺陷它仍然值得修。

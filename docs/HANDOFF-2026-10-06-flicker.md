# 交接文档：右侧栏浏览器「闪烁」与输入法 · 2026-10-05 → 10-06

> 写给下一个接手的人（或下一轮的我自己）。**先读这一份**，再按需读 `HANDOFF-2026-10-05-bugs.md`
> 和 `BLACK-CURTAIN-PROBE-2026-10-05.md`。
>
> 本文件如实区分 **实测** 与 **推断/未验证**。凡我没实测的，都标出来了。

---

## 0. 三十秒摘要

| 症状 | 状态 | 真因 |
|---|---|---|
| 面板闪黑幕 | **已找到真因并修复，待用户复测** | 面板在旧帧 blob URL 被 revoke 之后、新 `src` 生效之前有一段**无图窗口** |
| 中文输不进页面 | **未解决** | 未找到；最可能是**面板跑的是刷新前的旧 bundle**（有反证，见 §3） |

新构建 stamp：**`dsh-9784ebd2`**（上一版 `dsh-3e0b85dc`）。
装机目录 5 个产物 SHA256 全部 MATCH。

**用户下次要做的事**：重启 DSH + 刷新页面，然后看闪烁是否消失；并打开诊断行报告 `build` 字符串。

---

## 1. 闪烁（黑幕）：真因已找到

### 1.1 关键实测：**帧是好的，是面板把它画丢了**

用户报告「deepseek 官网正在闪」时，我当场直读插件自己送给面板的帧（`/live/frame`，
那正是面板要画的字节），同时用独立的 `Page.captureScreenshot` 在同一瞬间取图做对照：

```
samples: 40   live frames FLAT: 0   of those, page ALSO blank: 0
=> no blank frames in this window
```

**40 帧全部有内容、0 帧纯色**，而用户的眼睛看到的是坏的。
（我还把那 40 帧里的一帧存下来亲眼看过：完整的 deepseek 首页，内容齐全。）

这条把范围一次性钉死：**问题不在 Host、不在 CDP、不在传流，而在面板的绘制路径。**

### 1.2 真因：blob URL 的释放顺序

`src/client/panel/use-live-frame.ts` 的 `accept()` 原本是：

```js
this.releaseFrame()   // ← 立刻 revoke 旧帧的 blob URL
this.frameUrl = src
this.report({ frame: { src, ... } })   // ← 之后 React 才拿到新 src 并 commit
```

**旧帧的 URL 被 revoke 了，但 `<img>` 的 `src` 仍然指向它**，直到 React 完成下一次渲染。
在这个窗口里只要发生任何重绘，图片就**什么都画不出来** → 露出面板自身背景 → **闪一下**。

这解释了用户观察到的全部三个特征：

- **「闪一下」**（不是持续黑）：窗口很短，是渲染间隙而不是稳定状态。
- **「频率低了一些」**：帧率/时序变化会让窗口撞上重绘的概率改变。
- **「同一个界面在正常和 bug 之间徘徊」**：同一个像素区域，有时撞上重绘有时不撞。

### 1.3 修复

把「释放旧帧」从**立即**改成**等新帧解码之后**：新帧到达时把旧 URL 存进 `pendingUrl` 而**不** revoke，
由一个 `FRAME_HOLD_MS = 2000` 的兜底定时器释放（正常路径下一帧到达时自然替换）。
浏览器在无 URL 的情况下会**继续显示旧图**直到新图就绪，所以**永远不存在没有图的瞬间**。

**两条传输都修了**（这是重点，容易只修一半）：

- `LivePollLoop.accept()`（长轮询——**用户走的就是这条**）
- socket 传输里同样顺序的 `releaseFrame()` + `setFrame()`（第 1492 行附近）

### 1.4 测试与变异验证

`tests/live-surface.test.tsx` 新增「never revokes the frame that is still on screen」，
断言打在**可观测的顺序**上（URL 不得在它还是屏幕上那张时被 revoke），不碰任何内部字段。

**变异验证（必做）**：把 `accept()` 改回「立即 revoke」→ 测试变红，
报 `expected [ 'blob:order-1' ] to not include 'blob:order-1'` —— 正是那个死 URL 窗口。

全套：`tsc` 干净，`vitest run` **34 文件 / 742 测试全绿**（基线 741，只增）。

### 1.5 一条被推翻的旧结论（**不要再走**）

上一轮（`dsh-3e0b85dc`）的结论是「**后台标签的 screencast 会完全停止** → 网关重复送黑帧」，
并根据它加了 `Target.activateTarget`。**这条被队友 `curtain-probe` 当场否证**：

- 真机直读：插件推流的标签 `visibility=visible, hidden=false, hasFocus=true` —— **本来就是前台标签**。
- **我那条门禁测的是假信号**：`verify:live:streaming` 断言「后台 → 0 帧」，
  但**静止的前台页面 5 秒同样只给 1 帧**。变异验证：`A. 会动的页面+前台 → 101 帧/5s`、
  `B. 静止的页面+前台 → 1 帧/5s`。**B 和「后台」的数字一模一样**，所以那条门禁
  **根本区分不了「被后台」和「没在重绘」**。

**已修正（本轮做的）**：那条门禁**加了缺失的对照**——先证明页面在**动**（41 帧/4s），
再看后台（0 帧/4s），再看恢复（40 帧/4s），最后**冻住页面**再测（0 帧/4s）。
现在那两端的 40/41 帧把中间的 0 **夹住了**，所以那个 0 是「被后台」的证据而不是「没在重绘」的假象。
门禁头部也写明了**它不能证明什么**。6/6 通过。

`Target.activateTarget` 本身是**合理的**（让 Chrome 的前台与我们的选择一致），保留，但它**不是**黑幕的原因。

---

## 2. 队友独立发现的、值得记住的事实

`curtain-probe`（`docs/BLACK-CURTAIN-PROBE-2026-10-05.md`）：

- **空帧的确定签名**：`100% 单一颜色 + 体积极小（恒定 2000B）+ 尺寸完整`。
  同一瞬间独立截图**有内容** → 空的是 screencast 那条路，不是页面。
- 空帧率**随滚动深度单调上升**：`scrollY 0→0%, 656→4.5%, 1093→33%, 1202→100%`。
- 帧号在空帧处**仍然递增**（#350 id=6297、#353 id=6300、#356 id=6303）→ 不是网关卡在旧帧。
- **背景色随页面变**：用户那个页面是 `rgb(56,56,56)`，deepseek 是 `#f8f8f8`。
  **同一个现象，换页面只换背景色**——以前的排查在这上面绕了很久。

**⚠️ 但请注意**：上面这些是 `curtain-probe` 在**它自己的观测窗口**里测到的；
而我后来直读用户真机时是 **0/40 空帧**。所以「screencast 偶发空帧」**可能是真的、
但不是用户看到的那次闪烁的原因**（那次是面板侧的 URL 窗口）。两者都要记住，别混为一谈。

`ime-uplink2`（`docs/HANDOFF-2026-10-05-ime-uplink.md`）：

- 在**忠实复现长轮询部署**的前提下，上行链路 **20/20 全通**：
  `sink 发 compositionstart → panel 收到 → 4 条 POST 全 200 → 路由 200 → CDP 到正确 session → 页面字段变成 你好`。
- **变异验证**：`no-method`（api 上没有 `liveComposition`）、`throws`、`no-post` 三种改法
  **各 6 红、页面值为 `""`**，且共同形态**逐字等于用户描述**：
  **sink 有焦点、compositionstart 照常、`posts=0`、页面空、`client errors: []`、零报错**。
- 已否证：shell 代理不篡改（按 `forwardWebRequest` 精确形态打 → 200）、
  `Input.imeSetComposition` 是 session 作用域与前台 tab 无关、四种编辑器（input/textarea/contenteditable）都行、
  **视口抖动不影响合成**。

**`ime-uplink2` 的一条方法学教训值得刻在墙上**：它第一版仪器是坏的，
报 `posts=0 compositionstart=0`，**但同一次运行又报页面值 `"ni"` 通过**——两者不可能同真。
原因是它从不带 `package.json` 的目录跑，面板包了**重复的 React**。
**如果它信了那份读数，就会写出「post 根本没发出去」——正是当时被要求优先验证的假设。**
它现在让仪器**先自证**（markerRan/wrapper/selfTest + 每次测量前发自测请求并断言被记录），不通过直接抛错。

---

## 3. 输入法：**未解决**，且我有一个重要的反证

### 3.1 事实

用户原话：「**我的输入法候选词那个框的位置都是对的，但是输不进页面里面**」。

候选窗位置正确 ⇒ sink 拿到了焦点、OS 读到了正确的 caret 矩形。
所以**焦点那条链是通的**（上一轮的 `hasPicture`/`pointer-events` 修复有效），
断点只能在 sink 之后——而 `ime-uplink2` 把 sink 之后**逐段测通了**（§2）。

### 3.2 我的反证（**这条最重要，请先看**）

我在用户机器上**直读**了两件事：

1. **装机的 `lib/client.js` 含有全部新代码**：`hasPicture`、`data-dsh-keyboard-sink`、
   `keepKeyboardInSink`×3、build stamp `dsh-3e0b85dc`。
2. **`/client-report` 路由完全正常**：我用探针 POST 一份 1813 字节报告，**立刻能读回来**。

然后我请用户展开了面板诊断行，他读到的是 **`build dsh-3e0b85dc`** ——
**与装机产物一致**。

**但同时**：部署代码里有一个**无条件**的每 12 秒上报定时器（`panel.tsx:950`，
注释还专门写了「先 arm 后调用，避免一次抛错掐死」），而 **`/client-report-state` 里
从来没有过面板的报告**（我采样 20 秒、队友采样 72 秒，只看到我们自己的探针标记）。

**这两件事互相矛盾**：面板在跑新代码、路由正常、定时器无条件，却一次都没上报。
`reportClient` 的实现是 `(await this.post(...).catch(() => void 0))?.ok === true` ——
**`.catch` 把错误吞得干干净净**。

### 3.3 下一步应该查什么（我没有时间做完）

1. **为什么面板的 POST 没到？** 这是目前唯一没有解释的现象，而且它**同时**能解释输入法
   （`live/composition` 也是 POST，走同一条路）。**这是我最推荐的下一步。**
2. 我实测过围栏规则：`POST 带 Origin → 200`、`POST 无 Origin 无 cookie → 403`、
   `POST 带 dsh-auth-* cookie → 200`。Desktop 外壳从 `dsh-app://app/` 提供页面、
   **转发时会删掉 Origin**，靠附 cookie 通过。**所以下一步应该验证：面板的 POST 上到底有没有那个 cookie、
   以及 GET 与 POST 在这一点上是否有差别**（GET 显然通过了，因为画面在更新）。
3. 把 `.catch(() => undefined)` 换成**不吞错**的路径（`ime-uplink2` 建议接 `onError` 喂给
   已有的 `setReportProblem`，它没改 `src/`，按写作用域留给我）。**这本身就是一个真实缺陷**：
   它让两个症状都变成静默失败。

### 3.4 一条已在用户机器上实测、但**不是**黑幕原因的真实缺陷

`/live/frame` 的 `w`/`h` 参数会**真的改变共享页面的模拟视口，且没有恢复机制**。实测：

```
请求 900x1200  ->  页面 innerHeight 变成 1200，canScroll=false
请求 480x270   ->  页面变成 480x270
```

任何调用方（包括我的探针、也包括面板自己每次重算盒子）都能把页面尺寸改掉。
队友在同一时间窗独立复现（请求 900x1200 → 帧正好 1350x1800）。
**值得单独修**：把 w/h 的合法性约束到「与当前盒子一致」或加上恢复路径。

---

## 4. 我这一轮犯的错（**请引以为戒，尤其是观测纪律**）

1. **我的探针污染了用户的浏览器和页面状态。**
   - 我用 `browser_open` 打开了 GUI 页面 → **把用户的选中标签抢走了**（`/state` 一度指向那个无用页面）。
     已关闭并恢复。**教训：不要用侧边栏浏览器去读 GUI。**
   - 我早前把**调试文本当成 Bing 搜索词**打进了用户的 `tab-2` URL 里。
   - 我的 `/live/frame` 探针**改掉了共享页面的视口**（§3.4）。

2. **我把 `docH` 当成了「页面变空白」的证据，那是错的。**
   我看到 `docH=270` 就报告用户的标签页空了。队友直读：`innerH=270, docH=875, 正文271字符` ——
   **页面完好**。我把**模拟视口高度**和**文档高度**混为一谈。

3. **我的检测器又一次问错了问题。** 我一直在问「整帧是不是单一颜色」，
   而用户描述的是一块**逐渐降下的带**。改成逐行检测后才命中。
   （好的一面：这一次我**先给检测器做了自测**——喂一个已知有带的合成帧，证明它报得出来，
   再去看真实数据。这一步是必须的，前几轮就是省了它才白跑。）

4. **我那条 `verify:live:streaming` 门禁测的是假信号**（§1.5）。
   写门禁时**必须做变异验证**：改坏修复 → 必须变红；**改坏了还绿就是假门禁**。

---

## 5. 当前代码与仓库状态

### 已部署

```
build stamp   dsh-9784ebd2   (上一版 dsh-3e0b85dc)
装机产物      5 个文件 SHA256 全 MATCH
备份          lib-backup-flicker-<时间戳>  (新建，未覆盖既有备份)
              lib-backup-ime-uplink-20261005-172044 / lib-backup-imefix / … 均保留
```

### 门禁现状

| 门禁 | 状态 |
|---|---|
| `verify:live:aspect` | ✅ 24/24 |
| `verify:live:tabs` | ✅ 48/48 |
| `verify:live:quality` | ✅ 24/24 |
| `verify:live:flicker` | ✅ 通过 |
| `verify:bundle` | ✅ 通过 |
| `verify:ime` | ✅ 7/7 |
| `verify:ime-uplink2` | ✅ 20/20（含三种变异 14/20） |
| `verify:live:streaming` | ✅ 6/6（**已补上缺失的对照**，见 §1.5） |

### 待办清单（按优先级）

1. **用户复测闪烁是否消失**（重启 DSH + 刷新页面）。这是本轮修复的验收点。
2. **查「面板的 POST 为什么没到」**（§3.3）。这是输入法问题最可能的方向，
   而且能同时解释「面板从不上报」这个未解现象。
3. ~~重做 `verify:live:streaming`~~ ✅ **本轮已完成**（补了「冻住页面」的对照，见 §1.5）。
4. **修 `/live/frame` 的视口泄漏**（§3.4）。
5. **去掉 `sendInOrder` 里的 `.catch(() => undefined)` 静默吞错**（§3.3 第 3 点）。
6. `ime-uplink2` 提到 `docs/HANDOFF-2026-10-05-ime-uplink.md` 里还有一条它没改的建议，
   已记录，按写作用域留给下一个人。

---

## 6. 环境与操作要点（省得下一轮重新摸）

- 插件 Chrome 调试端口**每次启动都变**（见过 6025 / 8724 / 2254 / 13929 / 9372）。查法：
  ```powershell
  Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
    Where-Object { $_.CommandLine -match 'dsh-sidebrowser-18002' -and $_.CommandLine -match 'remote-debugging-port' } |
    ForEach-Object { if ($_.CommandLine -match '--remote-debugging-port=(\d+)') { $matches[1] } } | Select-Object -Unique
  ```
- Host 路由在 `http://127.0.0.1:19387/api/sidebrowser/*`，需要头
  `Origin: http://127.0.0.1:19387` + `X-DSH-Sidebrowser: 1`；**不带 Origin 也无 cookie 会 403**。
- 长轮询帧：`GET /live/frame?since=0&wait=900&w=&h=&dpr=1.5`，返回
  `1字节magic + uint32宽 + uint32高 + JPEG`；响应头 `x-dsh-frame-id` / `x-dsh-url` / `x-dsh-viewport` 很有用。
- **面板诊断行默认折叠**，按钮就是一个很小的 **`i`**（`{'i'}`，`data-dsh-diagnostics-toggle`），
  夹在状态行右边的按钮排里。**用户一开始找不到就是这个原因。** 展开后那行以 `build` 开头。
- **硬约束**：绝不删除 `%TEMP%\dsh-sidebrowser-18002`（用户登录态，5000+ 文件）；
  **绝不让 Chrome 窗口可见**；只清理自己建的 `dsh-*` 临时 profile。
- 本机 **github.com 被 hosts 屏蔽**；可用的外部访问是侧边栏浏览器或 `cdn.jsdelivr.net`。
- jsdom 的坑：需要首行 `// @vitest-environment jsdom` + `IS_REACT_ACT_ENVIRONMENT = true`；
  **jsdom 不实现 `pointer-events` 命中测试**，所以涉及真实点击/穿透的 bug 必须用真 Chrome 验。
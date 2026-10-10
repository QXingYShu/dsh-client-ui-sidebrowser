# DSH 内置浏览器 tab 的实现调研

> 目的:搞清楚 DSH 自带的那个「浏览器」右侧栏 tab 到底怎么实现的,以及 `dsh-sidebrowser` 能借鉴到什么程度。
>
> 结论先行:**Desktop 路径确实是 `<webview>`,而且第三方插件可以完整借用这条路(包括真的拿到租约、真的渲染出来、真的用 `executeJavaScript` 操控)。但它拿不到一个持久化的浏览器空间,也不可能在用户看不见时继续工作——所以我们不采用。**
> 配套的实测档案见 **[`WEBVIEW-CONTROL-STUDY.md`](WEBVIEW-CONTROL-STUDY.md)**。
>
> 调研时间:2026-10-04 · 后续所有结论均已用真机实验复核

---

## ⚠️ 先记这一条,不要记错

**内置浏览器自己的登录态,同样活不过一次 DSH 重启。**

磁盘实证:跑完一个完整会话后,`%APPDATA%\@deepseek-ai\dsh-desktop\Partitions\` 里
**只有 `dsh-platform-<sha256>`**(Platform 登录分区),
**连主进程自己批给它的 `dsh-sidebar-browser-<uuid>` 都不存在**——连写都不写。

所以**不要以为我们在「登录持久」上比它强**。我们强的是窄得多的一条:
**同一个 DSH 会话内登录稳定不丢**(持久的 Chrome profile 目录),它连这个都没有。

---

## 0. 摘要(给决策者,30 秒版)

| 问题 | 结论 |
|---|---|
| Desktop 路径是 `<webview>` 吗? | **是。**`document.createElement("webview")`,`lib/client.js:1336` |
| 手感更好是架构优势吗? | **是,而且比我们强的是「零」**——它没有任何输入转发/自绘管线,鼠标键盘直接进 Chromium guest。我们隔了 DOM→传输→CDP→JPEG→传输→DOM 一整圈 |
| 我们能自己渲染 `<webview>` 吗? | **能,实测能。**租约拿得到、页面渲染得出来、截图自证 |
| 模型能操控它吗? | **能,实测能**,`executeJavaScript` 往返 0.17–0.28 ms |
| 能不能用它那个持久化的浏览器空间? | **不能,实测三种绕法全被静默拒绝** |
| 它能在用户看不见时继续工作吗? | **不能。**面板收起后页面被节流到约 1/11;而我们的 CDP Chrome 是独立进程,一直在跑 |
| **最终决定** | **不做 webview 方案,只保留现有的 CDP 那一个标签页。** 依据见 [`WEBVIEW-CONTROL-STUDY.md`](WEBVIEW-CONTROL-STUDY.md) §8 |

---

## 1. Desktop 路径到底怎么实现的

### 1.1 结论:真的是 `<webview>`,而且是受管制的 guest

`node_modules/@deepseek-ai/dsh-client-ui-sidebar-browser/lib/client.js:1335-1344`:

```js
createElement(reservation) {
    const element = document.createElement("webview");
    element.className = Browser_module_css_default.webview;
    element.dataset.sidebarBrowserFrame = "webview";
    element.setAttribute("name", reservation.lease);
    element.setAttribute("partition", reservation.partition);
    element.setAttribute("allowpopups", "");
    element.setAttribute("src", "about:blank#" + reservation.lease);
    return element;
}
```

四个属性都是**契约的一部分**,不是可选项:

- `src = about:blank#<lease>` —— 主进程靠这个字符串认领租约(见 §1.3)
- `partition = <主进程批准的分区>`
- `name = <lease>`,同时是快捷键转发和弹窗路由的匹配键
- `allowpopups` → `disablePopups: false`;但主进程 `setWindowOpenHandler` 永远 `return { action: "deny" }`,把 http(s) 弹窗改走 `browserOpenRequested` 事件,在**插件自己的新标签页**里打开

渲染方式就是 `this.host.append(element)`(`client.js:1350-1355`)。**没有 canvas、没有 overlay、没有自绘光标。**

### 1.2 webviewTag 只在主窗口开

`app.asar` → `lib/main.js` → `createWindow(preload, show, primary)`:

```js
webPreferences: {
    preload,
    nodeIntegration: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    webviewTag: primary,        // ← 只有主应用窗口为 true
    devTools: true
}
```

同文件里另外两处 `webviewTag: false` 是 Platform 登录窗和更新对话框窗。所以:

- **Desktop 主窗口:** webview 可用
- **Web profile(`dsh web`):** 完全没有 `<webview>` 标签,只能走 iframe

这与 README 一致,也与客户端的分支判断一致(`client.js:1597-1598, 1631`):

```js
const carrier = globalThis.dshDesktop;
const desktop = carrier?.protocolVersion === 1 ? carrier.browser : void 0;
...
if (desktop === void 0) installFrames(ctx, () => createIframePage);
else ctx.inject(["workspaces"], (scope) => { installFrames(scope, (sessionId) => ...createElectronPage...) });
```

而 `lib/preload-app.cjs` 里:

```js
contextBridge.exposeInMainWorld("dshDesktop",
    location.protocol === "dsh-app:" && location.hostname === "app" && process.isMainFrame
        ? createProductApi()      // 含 browser 桥
        : { protocolVersion: 1 }); // ← web profile 下没有 browser
```

**用户在 DSH 桌面应用里,所以他看到的是 webview 路径。推论成立。**

### 1.3 分区策略(**本次调研最重要的发现**)

渲染进程不自己决定分区,它向主进程**申请**(`client.js:1158-1161`):

```js
const element = ...;
this.workspaceKey ??= await this.workspace(attachmentSignal);
const reservation = await this.bridge.acquire(this.workspaceKey);
```

`workspaceKey` 由 `browserWorkspace()`(`client.js:1407-1426`)生成,按 Session 所属工作区解析:

```js
const workspace = source.getSnapshot().items.find((item) => item.sessionIds.some((id) => id === sessionId));
return workspace === void 0 ? `session:${sessionId}` : `cwd:${workspace.path}`;
```

主进程 `lib/main.js` → `DesktopBrowserGuests.acquire`:

```js
acquire(owner, workspace) {
    if (typeof workspace !== "string" || workspace.length === 0 || workspace.length > 4096) throw ...;
    let partition = this.partitions.get(workspace);
    if (partition === void 0) {
        partition = `dsh-sidebar-browser-${randomUUID()}`;   // ← 注意:没有 persist: 前缀
        this.configureSession(session.fromPartition(partition));
        this.partitions.set(workspace, partition);
    }
    const lease = randomUUID();
    this.leases.set(lease, { owner, partition, attached: false });
    return { lease, partition };
}
```

Electron 官方文档明确定义了语义:

> If `partition` starts with `persist:`, the page will use a persistent session… **if there is no `persist:` prefix, the page will use an in-memory session.**

**两条独立的证据链说明内置浏览器的登录态不跨进程持久化:**

1. **代码层:** 分区名是 `dsh-sidebar-browser-<随机 UUID>`,无 `persist:` → 内存 session;而且 `partitions` Map 是 `DesktopBrowserGuests` 的实例字段,`new DesktopBrowserGuests()` 在每次应用启动时重建 → **每次启动都是全新的分区名**。
2. **实证:** `%APPDATA%\@deepseek-ai\dsh-desktop\Partitions\` 目录下**只有** `dsh-platform-9cd62ab5…`(Platform 登录分区,即 `persist:dsh-platform-<sha256>`),**没有任何 `dsh-sidebar-browser-*`** 目录。

> **所以用户说的「它比我们功能少、我们还能保存登录数据」是准确的,而且现在知道了原因:它不是没做持久化,是内存在重启后必然清空。** 这也意味着 webview 方案**不能**解决我们的登录态问题——它只会让我们也丢掉登录态。

**可配置性:** 分区**完全不可配置**。`acquire()` 接受任意 1–4096 字符的 workspace 标识(我们能控制逻辑身份),但返回的分区名由主进程生成,永远不带 `persist:`,也没有任何参数能要求一个具名/持久分区。

主进程对 session 的策略也是固定的、不可放宽的(`configureSession`):拒绝一切权限请求 / 权限检查 / 设备权限 / 屏幕共享,阻止一切下载,只放行 `http/https/ws/wss`(且禁止 URL 内嵌账号密码),并禁止导航到 DSH Host 自身(`isApplicationHost`)。guest 上还有 `will-attach-webview` 禁止嵌套 webview、`login` 事件阻止 HTTP 认证。

### 1.4 输入怎么进去的:**完全不经过 JS 桥**

这是「手感好」的直接原因。主进程里唯一的桥接是 `attachInput`,它转发的是 **DSH 全局快捷键**,不是鼠标:

```js
// lib/main.js
const createMainWindow = () => {
    const window = createWindow(appPreload, false, true);
    browserGuests.bind(window, (guest, name) => shortcuts.attachGuest(window, guest, name));
    ...
};
// shortcuts 对象里:
attach(window) { attachInput(window, window.webContents); },
attachGuest: attachInput,
```

preload 侧按元素筛选,确认了它的作用范围(`lib/preload-app.cjs`):

```js
if (input.kind === "webview") {
    const element = document.activeElement;
    if (element?.matches("webview[data-sidebar-browser-frame]") !== true
        || !element.isConnected || input.frameName === ""
        || element.getAttribute("name") !== input.frameName) return;
    listener(input);
}
```

**结论:**

| 通道 | 内置 webview | 我们 CDP |
|---|---|---|
| 鼠标移动 / 点击 / 滚轮 | **原生直达 guest renderer**,无任何转发 | DOM pointer/wheel → 传输 → Host → CDP `Input.dispatchMouseEvent` |
| 页面内键盘输入 | 原生 | 合成 `dispatchKeyEvent`(带 VK 码表)+ 传输往返 |
| 光标形状 / hover / 选区 | **Chromium 自己画** | 我们 `cursor: none` + 自绘 12px 圆点 |
| DSH 全局快捷键 | 桥进 guest(唯一的桥) | 无 |

`ElectronWebviewPresentation` 里对元素的全部操作是:`append` / `remove` / `setAttribute('aria-label')`(`client.js:1350-1361`)。**没有任何光标、点击、滚轮的自绘或转发代码。**

> **用户推论成立,而且可以说得更强:我们的「手感差」不是 bug,是架构天花板。** 它省掉的是我们必然要付的那一整圈往返。

---

## 2. 第三方插件能不能借用这条路(**重点**)

### 2.1 能自己渲染 `<webview>` 吗:**能**

三个前提都成立:

1. **标签是窗口级开的**,不是插件级。`webviewTag: primary` 对该窗口内所有渲染进程代码生效,内置插件没有任何独占权。
2. **租约桥对所有 client 插件可见。** `contextBridge.exposeInMainWorld("dshDesktop", …)` 挂在**主世界**,内置插件自己就是 `globalThis.dshDesktop.browser`(客户端代码,`client.js:1597`)。第三方 client 插件跑在同一个渲染进程主世界——在已发布的 DSH 包里 grep 不到任何 `isolatedWorld` / `executeInIsolatedWorld` / 插件沙箱。内置能做到,我们就能做到。
3. **主进程的校验是「租约驱动」的,不是「调用者身份驱动」的**(`lib/main.js` → `bind()`):

```js
owner.on("will-attach-webview", (event, preferences, params) => {
    const id = typeof params.src === "string" && params.src.startsWith("about:blank#") ? params.src.slice(12) : "";
    const lease = this.leases.get(id);
    if (lease === void 0 || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
        event.preventDefault();
        return;
    }
    lease.attached = true;
    for (const key of Object.keys(preferences)) if (key !== "disablePopups") Reflect.deleteProperty(preferences, key);
    Object.assign(preferences, { partition: lease.partition, nodeIntegration: false, ..., sandbox: true, ... });
    params.httpreferrer = "";
});
```

只要 `src` 以 `about:blank#` 开头、`partition` 等于该租约的分区、租约属于本窗口且未被占用,就放行。**自己调一次 `acquire()` 拿到的租约,天然满足全部条件。**

**web profile 下**:没有 `dshDesktop.browser`,`<webview>` 标签也不存在,该模式必须按载体隐藏。

**CSP 限制**:不存在。`<webview>` 是 Electron 特权元素,宿主文档的 CSP 不作用于它。

### 2.2 代价:登录态**必然**丢失(三条独立阻断)

想让 webview 用我们那个 `%TEMP%\dsh-sidebrowser-<USER>` 持久化 Chrome profile,**三条路全堵死**:

1. **主进程强制覆写。** 上面 `will-attach-webview` 先 `delete` 掉除 `disablePopups` 外的所有 preference,再 `Object.assign` 一个固定对象,`partition` 必为租约分区。我们无法请求别的 session。
2. **API 不提供。** `acquire()` 返回的分区名由主进程生成,永远带随机 UUID 且永远没有 `persist:` 前缀。没有任何参数、没有任何返回值能让我们指定分区串。
3. **Electron session ≠ Chrome profile。** 即便能指定,Electron 的 `Session` 存的是 Electron `userData/Partitions/<name>/Network/Cookies`(Chromium cookie DB),不是一个可插拔的 `--user-data-dir`;而且我们的 profile 目录正被一个运行中的 Chrome 进程独占,**第二个 Chromium 进程无法附着到同一 profile 目录**。

> **判定:webview 会话和我们的 Chrome 是两套互不相通的 cookie jar,不存在任何共享机制。这不是「配置没找到」,是三层的硬阻断。**

### 2.3 能不能复用它的 tab kind:**只能接管,不能并存**

两套注册表,规则不同:

**(a) Slot 层——`sidebar.right.pane.tab` 是 keyed seat,key 是插件 id**

`dsh-client-ui-slots/lib/index.js:175-179`:

```js
case "keyed": {
    if (options.key === void 0) throw new Error(`keyed slot "${options.name}" requires options.key`);
    const occupant = rec.entries.find((e) => e.options.key === options.key && (e.options.priority ?? 0) === priority);
    if (occupant) throw new Error(`keyed slot "${options.name}" already has an entry for key "${options.key}" ...`);
```

渲染时按 `entryKey: definition?.id ?? tab.kind` 分发(`dsh-client-ui-sidebar-right/lib/client.js:5550-5551`)。内置注册 `key: BROWSER_ID = "@deepseek-ai/dsh-client-ui-sidebar-browser"`,我们注册 `key: SIDEBROWSER_TAB_ID = "@dsh-external/dsh-client-ui-sidebrowser"`(`src/client/surfaces.tsx:875`)。**不同 key,不冲突,今天就是并存的。**

想「借用它的 key」→ 同 key 同 priority **抛错**;换 priority 做 shadow 是合法的,但那等于替换。

**(b) Tab kind 层——可以接管**

`dsh-client-ui-sidebar-right/lib/client.js:8620-8632`:

```js
extension: 3, builtin: 2, fallback: 1
const DEFAULT_BAND = "extension";
function coexists(slot, band) {
    return band !== "fallback" && slot.inForce.band !== "fallback"
        && slot.inForce.band !== band && slot.shadowed === void 0;
}
register(definition) {
    ...
    if (this.ids.has(id)) throw new Error(`sidebarRight: tab type id "${id}" is already registered`);
    const held = this.kinds.get(kind);
    if (held !== void 0 && !coexists(held, band)) throw new Error(`sidebarRight: tab kind "${kind}" is already registered (${held.inForce.band})`);
```

内置用 `priority: "builtin"` 占着 `kind: "browser"`。**我们若以默认的 `extension` band 注册 `kind: "browser"`,是合法的,并且会顶掉内置浏览器 tab。**

但那是**替换**,不是**新增一种渲染模式**:接管后 kind `browser` 的 tab 派发到我们的 entry key,内置的 webview 就不再是这个 kind 的实现。我们自己的 `sidebrowser-cdp` kind 不受影响。

> **判定:新增 webview 模式不需要碰 `kind: 'browser'`,也不需要碰内置的任何东西。用我们自己的新 id + 新 kind 即可——这也是我们现在的做法。**

---

## 3. 混合方案(B)的可行性

设想的 B 是:能内嵌的走 webview/iframe,不能内嵌的走 CDP 投屏。逐条评估:

### 3.1 「怎么可靠判断能不能内嵌?」——**桌面端不需要这个判断**

- **`<webview>` 完全不受 `X-Frame-Options` / CSP `frame-ancestors` 约束。** 它不是被「嵌入」的文档,是一个独立 WebContents。DSH 主进程自己的 `allowedNavigation()` 只拦「导航到 DSH Host 自身」,没有任何 framing 相关检查。
- **README 里「很多站点拒绝 iframe 嵌入」只适用于 web profile 的 iframe 路径**(`IframePresentation`,`client.js:918-985`)。桌面端走 webview 就没有这个问题。
- **Client 读不到跨域响应头**——这点是对的,但因此也不需要读。

**若将来真要做(比如给 web profile 用):** Host 侧 `fetch` 读响应头是可行的,但**只能当启发式,不能当保证**:

- `X-Frame-Options` 是**逐响应**的;重定向、中途 meta-refresh、JS 跳转后再看新文档的头,结论会变
- 站点可按路径、按 UA、按 `Sec-Fetch-Dest` 区别返回
- 还有 frame-busting(页面自己跳出 iframe)、`frame-ancestors` 白名单
- iframe 嵌入失败时浏览器往往**静默**:既可能触发 `load` 也不给内容,也可能什么都不触发(README 自己承认)

所以正确的用法是:**用它排序,不它做判定;永远保留「超时 + 无内容」的兜底回退。** 桌面端则完全不需要。

### 3.2 走 B 的话登录态怎么办:**两套 cookie,且新的那套更差**

用户在 webview 里登录 ≠ 在我们 Chrome 里登录(§2.2)。更糟的是:webview 那套**每次 DSH 重启必然清空**(§1.3)。也就是说,把 webview 作为默认渲染路径,会让用户**丢掉我们现在唯一已经做得比它好的东西**。

这与用户的诉求正好相反。**单靠这一条,B 就不能作为默认路径。**

### 3.3 模型还能读到吗:**能**——⚠️ 本节原结论已被真机实测推翻

> **更正(2026-10-04,真机实测后)。** 本节原先写「读不到……在该 tab 内,AI解释 / 翻译 / 文本视图 / `browser_read` 全部失效」。**那是错的。**
> `<webview>` 元素暴露 `executeJavaScript(code)`,它跑在**页面的主世界**,可以读 DOM、填输入框、点按钮,往返实测 **0.17 ms**。上面四项能力全部可用,而且比 CDP 快约 70 倍。
> 完整的逐条能力表、实测证据和诚实的「做不到」清单见 **[`WEBVIEW-CONTROL-STUDY.md`](WEBVIEW-CONTROL-STUDY.md)**。
>
> 原判断错在哪本身就是结论的一部分:我假设「guest 是我们不拥有的独立 Chromium,没有 DevTools 端口,所以模型看不见它」。**错在——模型不需要 DevTools 端口也能驱动页面,页面自己就是可编程的。**

我们所有「读页面」的能力都经由 CDP 进入我们自己的 Chrome target:

- `/text` 页面文本视图 → `driver.extractText`(`document.body.innerText`)
- `browser_read` agent 工具(含 headings / links / 表单选择器清单)
- **AI解释** → `deepseek-web.ts`:navigate → text 取「前」快照 → type 输入框 → Enter → 轮询 text → `extractAnswer`
- **翻译** → 同上,`api.text` 轮询判定稳定

这四件事本质上都是「读 DOM + 填输入框 + 点按钮 + 再读 DOM」。`executeJavaScript` 三样都能做。

**仍然互斥的只剩两样**(实测确认):登录态跨重启持久化,以及 CDP 的网络层能力(请求/响应/拦截/控制台)。

### 3.4 「更简单的第三种:加一个『用内置浏览器打开』按钮」

可行,但要诚实地看待价值:

- `sidebarRight.openTab('browser', { params: { url } })` / `openTabFromTarget('browser', target)` 就能打开内置 tab 并带上地址,成本极低(几十行 + 一个 locale 条目)。
- 但它是**逃生舱,不是融合**。点进去之后:模型看不见、我们的功能全没有、登录态重启即失。
- 它唯一的真实价值是:**给用户一个「我就想快点看一眼这个页面」的出口**,以及顺带证明我们的诊断没错。

可以做,但**不要把它当成对用户诉求的回应**。

---

## 4. 真正的解法:两种人格,两个 tab kind

用户想要的「结合两个的优点」在一个 tab 里做不到,但可以在**两个 tab** 里做到:

| | 我们的 `sidebrowser-cdp`(保留) | 新的 webview tab kind(新增) |
|---|---|---|
| 光标 / 点击 / 滚轮 | 隔一层 | **原生** |
| 输入延迟 | 一圈往返 | **零额外** |
| 登录态 | **持久**(Chrome profile) | 进程内有效,重启即失 |
| AI解释 / 翻译 / 文本视图 / `browser_read` | **有** | 无 |
| 模型可驱动 | **是** | 否 |
| 载体 | Web + Desktop | **仅 Desktop** |
| 站点限制 | 无 | 无(webview 不受 framing 约束) |

一个管「模型能操作、能记住登录」,一个管「人手点起来像原生」。**用户想要的那个按钮,其实是「这个页面我只想自己看」——那正好就是 webview 的人格。**

---

## 5. 方案建议(按收益/代价/风险排序)

### 方案 1 — 新增一个 webview 渲染模式的 tab kind ✅ **推荐**

**改哪里**

- 新增 `src/client/webview/`(页面提供器 + DOM 呈现),对齐内置的三件套职责:`ElectronWebViewImpl`(导航状态)、`ElectronWebviewPresentation`(标签创建/挂载/销毁)、`browserWorkspace`(工作区身份)。约 200–250 行。
- `src/client/surfaces.tsx` 增加一个 `SidebarRightTabDefinition`(**新 id + 新 kind**,例如 `sidebrowser-webview` / kind `sidebrowser-webview`),以及一对新的 keyed 注册(`sidebar.right.pane.tab` + `.title`),指向新组件。
- 载体守卫:`const bridge = (globalThis as any).dshDesktop?.protocolVersion === 1 ? (globalThis as any).dshDesktop.browser : undefined`。无桥时不注册该 kind(Web profile 自动不出现)。

**必须逐字复制的协议**(否则 `will-attach-webview` 会 `preventDefault()`,你得到一个永远空白的 webview):

```
document.createElement('webview')
  name      = reservation.lease
  partition = reservation.partition
  src       = 'about:blank#' + reservation.lease
  allowpopups = ''
```

生命周期:`acquire(workspace)` → 创建元素 → 监听 `dom-ready` / `did-navigate` / `did-fail-load` → `element.loadURL(url)` → 卸载时 `bridge.release(lease)`(必须 await,否则会话泄漏)。

**用户会看到什么**:侧栏多一个「浏览」tab。打开即原生手感,无 40 ms 量化、无 JPEG 往返。

**会失去什么**:该 tab 内 AI解释 / 翻译 / 文本视图 / `browser_read` / 模型驱动;登录态重启即失;仅桌面端可用。**这些在现有 CDP tab 里全都还在。**

**工作量**:中,约 1–2 天(含降级路径与测试)。

**风险**:
- `dshDesktop.browser` 与 `will-attach-webview` 租约协议是**未公开的内部实现**,DSH 升级可能改。**必须做优雅降级**:能力探测失败时不给用户开一个永远空白的 tab。
- 主进程策略(权限全拒、下载全禁、无弹窗、无嵌套 webview、HTTP 认证阻止)是**写死的**,我们无法放宽。特别注意:内置 UI 里那个「关闭沙箱限制」开关是 **iframe 专属**(`BrowserFrameState.sandboxEnabled`),**webview 上没有、也不会有**——不要在 UI 里露出来。
- 新 kind 必须注册在 `extension` band 且用全新 id,否则与内置或与未来的自己冲突。

---

### 方案 2 — A 架构内的手感微调(与方案 1 互不冲突,可先做) ✅ **推荐,便宜**

如果不想碰 `dshDesktop` 这条未公开路,这几项能把可感知的延迟再压一压:

| 改动 | 位置 | 说明 |
|---|---|---|
| `keepMounted: true` | `src/client/surfaces.tsx:271` | 内置在桌面端用 `keepMounted: desktop !== undefined` 保住 guest,所以它的 tab 切换是**瞬时**的;我们是 `false`,每次切换重建。Host 侧 `IDLE_STOP_MS = 5000` 会在空闲 5 秒后停掉帧源,所以代价可控。**这是最便宜的一条,建议先单独试。** |
| `LIVE_POLL_MIN_INTERVAL_MS` 40 → ~16 | `src/client/panel/use-live-frame.ts:542` | 桌面端走长轮询(`dsh-app://app/` 派生不出 `ws:` URL,见 `use-live-frame.ts:587-591`),这个值是帧到达的量化下限。调小 = 帧更及时,代价是回环请求更频繁。 |
| `LIVE_INPUT_THROTTLE_MS` 30 → ~16 | `use-live-frame.ts:525` | 轮询路径上输入被人为节流 30 ms,这是**我们自己加的**延迟。移动已按 rAF 合并,可再降。 |
| 光标点语义微调 | `src/client/sidebrowser.module.css:239-260` | 现在的 12px 圆点写法是对的(直接写 `style.transform`,绕开 React,见 `live-surface.tsx:505-517`)。可以做的:页面静止时把圆点调淡,让「圆点已经到、像素还没到」的不一致可见,减少「点不准」的错觉。**这是诚实性改进,不是延迟改进。** |

**用户会看到什么**:切换 tab 更跟手,输入和滚动迟到感略减,光标与画面的不同步更可预期。
**会失去什么**:几乎为零,只有一点回环带宽。
**工作量**:小,半天到一天。
**风险**:低。⚠️ 唯一要注意的是 `docs/RUNTIME-FINDINGS.md` §5.2 那颗雷——`ScreencastBridge.stop()` 的 `Page.stopScreencast` **不 await 就发出去**,`gateway.attach()` 也不 await `stop()`。本方案不切换 source,所以不触发;但**任何将来的热切换都会踩它**。

---

### 方案 3 — 让桌面端也用 WebSocket ⚠️ **谨慎,收益有上限,需权衡安全**

桌面端目前走长轮询(`use-live-frame.ts:583-593`),因为 `dsh-app://app/` 派生不出 `ws:` URL。理论上可以显式指向 `ws://127.0.0.1:<hostPort>/api/sidebrowser/live`。

**但会撞上信任围栏。** `src/host/routes.ts:121-137`:

```js
export function isTrustedSidebrowserRequest(req) {
    if (!browserSameOriginMarker(req)) return false;
    ...
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    return new URL(origin).host === hostUrl.host;   // 'dsh-app://app' 的 host 是 'app',永远不等
}
```

浏览器发起的 WebSocket 握手**一定带 `Origin`**,所以桌面端会被 `refuseUpgrade` 拒掉。要放行就得在围栏里为 `dsh-app://app` 开口子——而 `live-gateway.ts:1616-1622` 的注释明确说明了这条 socket 是「进入用户已登录浏览器的远程控制通道」,`docs/LIVE-VIEW.md:195-198` 也写着放松围栏「会削弱保证」。

**收益上限也要说清楚:** 去掉的是最多 ~40 ms 的量化 + 每帧 HTTP 开销。已测得点击→成帧 **12 ms**、30 fps(`docs/LIVE-VIEW.md` §8)。**这不是量变到质变。**

**判定:建议先做方案 2 的 `LIVE_POLL_MIN_INTERVAL_MS`,用实测决定要不要为这点收益去动安全围栏。** 如果要做,围栏改动必须限定在 upgrade 路由、并且加一个 Host 启动期生成的令牌作为第二因子,不能只靠 Origin。

---

### 方案 4 — 混合渲染(webview 优先 + CDP 兜底) ❌ **不建议**

§3.1/§3.2/§3.3 已经说明:桌面端不需要内嵌预检、登录态只会变差、模型会读不到。**三个支柱同时被拆掉,换来的只是「少数本来就能用 iframe 的页面快一点」。** 收益接近零,复杂度却是方案 1 的好几倍。

---

## 6. 明确不建议做的事

1. **不要抢注 `kind: 'browser'` 去「复用」内置 tab。** 语法上合法(extension band 顶掉 builtin),语义上是**替换 DSH 自带浏览器**而不是新增一种模式,并让用户失去一个本来就在的功能。这是个不同的决策,不该由实现细节顺手带出来。
2. **不要试图让 webview 和我们的 Chrome 共用登录态。** §2.2 三条独立阻断,任何一条都足以否掉。
3. **不要在同一个 tab 里运行时热切换 `ScreencastSource`。** `docs/RUNTIME-FINDINGS.md` §5.2 实测记录了这条路径会因未 await 的 `Page.stopScreencast` 落到新 source 之后而**一条帧都收不到**。要两种渲染就开**两个 tab kind**,别在一个 tab 里换。
4. **不要为桌面端做「能不能内嵌」的预检。** `<webview>` 不受 framing 头约束,预检是白做的;即便为 web profile 做,Host 侧 fetch 读头也只能当启发式。
5. **不要把「用内置浏览器打开」当成对用户诉求的回应。** 它可以是逃生舱,但它不融合任何东西。

---

## 7. 给决策者的一句话

> 内置浏览器的优势不是「写得好」,而是**它什么都不做**:一个原生 `<webview>`,鼠标直接进 Chromium。
> 它的代价是**登录态每次重启都清空**——这一条经实测仍然成立。
>
> ~~**模型完全读不到**~~ —— **此半句已被实测推翻**:`executeJavaScript` 跑在**页面主世界**,模型读页面、打字、点击全都能做,往返 0.17 ms,比 CDP 快约 70 倍。完整证据见 [`WEBVIEW-CONTROL-STUDY.md`](WEBVIEW-CONTROL-STUDY.md)。
>
> **真正剩下的差距只有两项:登录态跨重启,以及 CDP 的网络层能力(请求/响应/拦截/控制台)。**
> 所以「结合两者」仍然值得做,但理由变了:不是「一个能操控、一个不能」,**而是「一个手感原生且操控极快,一个登录不丢且能做网络层的事」**。而第二条路我们**不需要改 DSH 一行代码**就能走通。

---

## 附录:证据索引

| 结论 | 证据位置 |
|---|---|
| `<webview>` 创建与四属性 | `node_modules/@deepseek-ai/dsh-client-ui-sidebar-browser/lib/client.js:1335-1344` |
| 载体分支(Desktop vs web) | 同上 `:1597-1598, 1631-1634` |
| workspace → `cwd:<path>` / `session:<id>` | 同上 `:1407-1426` |
| 输入零转发(仅快捷键桥) | `app.asar` `lib/main.js` `attachGuest: attachInput`;`lib/preload-app.cjs` `webview[data-sidebar-browser-frame]` 筛选 |
| `webviewTag: primary` | `app.asar` `lib/main.js` `createWindow()` |
| `dshDesktop` 仅主世界/仅 app 文档 | `app.asar` `lib/preload-app.cjs` `exposeInMainWorld("dshDesktop", …)` |
| 分区名无 `persist:` + 每次启动新 UUID | `app.asar` `lib/main.js` `DesktopBrowserGuests.acquire` |
| 租约校验 / preference 强制覆写 | 同上 `bind()` 的 `will-attach-webview` |
| session 固定策略、禁下载禁权限 | 同上 `configureSession` / `allowedNavigation` / `isApplicationHost` |
| **无 `persist:` 前缀 = 内存 session** | [Electron `session` 官方文档](https://www.electronjs.org/docs/latest/api/session) |
| **实证:磁盘上无 sidebar-browser 分区** | `%APPDATA%\@deepseek-ai\dsh-desktop\Partitions\` 仅 `dsh-platform-9cd62ab5…` |
| keyed slot 同 key 同 priority 抛错 | `node_modules/@deepseek-ai/dsh-client-ui-slots/lib/index.js:175-179` |
| slot 按 `definition.id` 分发 | `node_modules/@deepseek-ai/dsh-client-ui-sidebar-right/lib/client.js:5550-5551` |
| kind band 共存规则 / 接管语义 | 同上 `:8618-8632, 8690-8697` |
| iframe 路径与 sandbox 串(web 专用) | `lib/client.js:918-985`(内置包) |
| 我们自己的注册(key = 插件 id,非 kind) | `src/client/surfaces.tsx:116-122, 266-282, 873-888` |
| 桌面端走长轮询的原因 | `src/client/panel/use-live-frame.ts:583-593` |
| 长轮询量化 / 输入节流 | 同上 `:525, 542` |
| 信任围栏拒绝 `dsh-app://app` 握手 | `src/host/routes.ts:121-137`;`src/host/live-gateway.ts:1616-1645` |
| 光标 / `<img>` 渲染 / 坐标映射 | `src/client/panel/live-surface.tsx:413, 261-276, 505-517, 650-685`;`src/client/sidebrowser.module.css:194-260` |
| 已测延迟与帧率 | `docs/LIVE-VIEW.md` §8(点击→成帧 12 ms,30.3 fps);§9(dpr 三重坑) |
| source 热切换地雷 | `docs/RUNTIME-FINDINGS.md` §5.2 |
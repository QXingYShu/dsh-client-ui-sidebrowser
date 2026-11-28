# dsh-sidebrowser

[English](README.md) | 中文

给 DeepSeek Harness（dsh）Web GUI 右侧栏加一个**可控的真实浏览器**：在对话旁边打开 DeepSeek 网页版、Bing、百度/有道翻译或任意网址，让你正在看的页面**成为模型能读、也能操作的那个页面**；并且在对话里选中一个词或一句话时，选区旁边会浮出一个小框，提供「AI 解释」「翻译」和「复制」。

---

## 为什么需要它

先说最关键的技术事实，因为它决定了这个插件的形态：

**DeepSeek 网页版、Bing、Google 都不允许被跨域 `<iframe>` 嵌入。** 它们返回 `X-Frame-Options`，或者在 CSP 里声明 `frame-ancestors`，任何 `<iframe>` 只会得到一片空白或「拒绝连接」。也就是说，「在 GUI 里内嵌一个网页版 DeepSeek」这条路在浏览器安全模型下是不存在的，不是某家厂商的开关问题。

所以这个插件**不在 GUI 里内嵌 webview**。它做的是：

- Host 进程在你自己的机器上**启动一个真实的 Chrome**，用 `--remote-debugging-port` 打开 CDP（Chrome DevTools Protocol）端口并驱动它；
- 右侧栏那个 tab 因此是一个**遥控面板**：浏览器当前页面的实时画面、地址栏、后退/前进/刷新、「页面文本」开关、以及标签页条；
- 这个实时画面是**主机 Chrome 的投屏，不是内嵌的浏览器**。页面仍然跑在主机上（跨域 frame 的限制没有变），但画面是 Chrome 自己用 `Page.startScreencast` 推出来的 JPEG 帧，经一条 WebSocket 直接送到面板；**你可以在画面上直接点击、打字、滚动**，输入被转成 `Input.*` 事件送回页面。
- 面板还会把自己有多宽多高告诉 Host，Host 用 `Emulation.setDeviceMetricsOverride` 把页面**按侧栏的实际尺寸排版**。所以画面和侧栏是同一个形状、同一份分辨率，没有黑边，字也是按它被显示的字号渲染的。侧栏拖宽拖窄，画面跟着变。详见 [`docs/LIVE-VIEW.md`](docs/LIVE-VIEW.md)。

由此产生几条必须说清楚的性质：

- **默认不弹窗口。** `headless` 默认打开，所以页面留在侧边栏里，不会有任何东西挡在对话前面。它仍然是你本机上一个真实的浏览器——不需要另外安装一个应用，你机器上需要已经装着 Chrome 或 Edge——只是你不主动要就看不见它。
- **真实窗口可以随时叫出来。** 点面板的 `▣`，或由 agent 调用 `browser_window {action:"show"}`。Chrome 无法在运行中增删自己的窗口，所以这个开关是**用同一个 profile 目录重新拉起浏览器**——登录态因此保留，全部标签页及其稳定 id、归属和选中状态都会恢复；但未提交的文字可能丢失。设置项 `headless` 效果一样，但需要重启 DSH 才生效。
- **按需启动。** 只有你第一次使用（打开标签页、调用工具、访问路由）时才会拉起浏览器；装载插件本身不会每次启动 Host 都弹窗。
- **独立 profile 目录。** 插件给这个 Chrome 一个专用的 `--user-data-dir`，所以你在为此专门叫出来的那个窗口里**手动登录一次 DeepSeek**，登录态就会一直保留下来。这个登录流程正是整个功能的地基。
- **这就是模型能读到 DeepSeek 网页的原因。** 模型需要页面文本，而跨域 frame 永远给不了它；一个 Host 端驱动的真实 Chrome 可以。

### 与内置 browser 标签页的区别

| | 内置 `@deepseek-ai/dsh-client-ui-sidebar-browser` | 本插件 `dsh-sidebrowser` |
| --- | --- | --- |
| tab kind | `browser` | `sidebrowser-cdp` |
| 渲染方式 | 应用内 **iframe**（Web）/ Electron `<webview>`（Desktop） | 主机上一个**真实 Chrome**，通过 CDP 驱动，右侧栏显示其实时画面 |
| 能否加载 DeepSeek / Bing / Google | **不能**——这些站点拒绝被跨域 frame 嵌套 | **能**——它根本不走 frame |
| 模型能否读取并操作页面 | 不能 | 能：`browser_read` / `browser_act` / … |
| 选中文本 AI 解释 / 翻译 | 无 | 有 |

两者**共存**：它们是不同 kind、不同实现 id 的两个 tab 类型，谁也不覆盖谁，可以同时开着。内置那个的文档也直说了这一条——如果你的站点拒绝 iframe 嵌入，或者你需要本包不提供的浏览器能力，就该用明确的外部浏览器操作。

如果你只是需要普通的网页浏览，内置那个 tab 可能已经够用；本插件针对的是「让模型读、并且操作我正在看的这个页面」这个需求。

---

## 功能

1. **右侧栏浏览器。** 在对话旁边开一个 tab（tab 类型 `sidebrowser-cdp`），打开 DeepSeek 网页版、Bing、百度翻译、有道翻译或任意 http(s) 网址。面板提供：可交互的实时画面、地址栏（可输入网址或直接搜）、后退 / 前进 / 刷新、输入条、「页面文本」开关，以及标签页条（新建 / 关闭 / 切换）。实时画面是主机 Chrome 的 screencast 投屏，**可以直接点、可以打字、可以滚动**；页面按侧栏的实际尺寸排版，所以画面没有黑边、字也不糊，侧栏拖宽拖窄画面跟着变。面板还保有一个最小高度，侧边栏再窄也只会把页面显示得小一点，而不是整个塌成空白。tab 的标题会跟着当前页面的标题走，标题太长会截断，鼠标悬停能看到完整内容。
2. **Agent 工具。** 会话里的模型拿到 6 个 `browser_*` 工具：把页面当分页文本读、在页面上做动作（19 个动词，从一个点击到一个把文件内容拖进表单）、管理有名字的标签页、以及文字不够用时截图。工具和侧边栏**共用同一个 driver**：你手动开的页面，模型读的就是那一个；模型开的页面，也会出现在你的侧边栏里——正因为如此，标签页才带着 owner 和 name，好让一个会话读不到、改不了名、导航不走、也关不掉另一个会话的页面。可以用设置里的 `agentTools` 单独关掉这层能力而保留侧边栏。
3. **选中文本小工具。** 在对话里选中任何词或一句话，旁边会出现一个小框：**AI 解释**（走 DeepSeek 网页版，不消耗 API 额度，用的是你网页版的对话历史）、**翻译**（走翻译站，按选区形状分流——见下文——只有在翻译站完全渲染不出可读文字时才回退到 DeepSeek 网页版）、**复制**。可以用设置里的 `selectionPopup` 关掉。

### 在面板里打字：输入条

实时画面是一张 JPEG，所以在画面里点进一个输入框时，真正的键盘焦点落在面板的**图片**上——而图片不是可编辑元素，输入法只往可编辑元素里合成。于是按下 n、h、i、a-o 的时候，候选框照常弹出，选完之后**页面里什么都没有**：候选有了，文字没进去。

**输入条**（工具栏里的 ⌨）是为此准备的，它是 DSH 窗口里一个真正的 `<textarea>`。在��里打字，**Enter** 把文字插进页面当前聚焦的输入框**并提交**，**Shift+Enter** 换行；也可以用两个按钮——**插入**只把字放进去，**发送**放进去之后再补一个 Enter。输入条会告诉你文字到底进没进去：受控输入框，或者压根没有可输入的地方的页面，都会悄悄把内容吞掉。

**有一件事是架构固有的，不是故障。** 候选框由**操作系统**绘制，锚在这个窗口里的插入符上；而文字要落到**另一个**窗口的页面里。两者不在同一个坐标空间，所以选候选的时候，你看不到这段字会落在镜像页面的哪个位置。合成本身是通的——提交、取消、受控输入框都在真 Chrome 上验过——只是预览不会跟着远端的光标走，面板里也没有任何办法让它跟。这个限制没法靠代码消除，能缓解的是：这段文字始终就在你手边的输入条里。

### 我们验过什么，没验过什么

`tests/` 里的测试套件**只有 jsdom**——`tests/helpers.ts` 里写明了规矩：「No Chrome, no network」。所以**测试全绿只说明管道是对的，不代表真实世界被跑过**。这次改版里有三轮正是栽在这句话上，所以实时画面现在另有一批**真浏览器验收门**，在 `scripts/` 下，见[用真实浏览器验证](#用真实浏览器验证)。

这个区分对门没覆盖到的东西依然成立：任何一条不在门清单里的、关于实时画面/输入/输入法的结论，都只是**断言**而不是**实测**。在相信它之前请先读 [`docs/VERIFICATION.md`](docs/VERIFICATION.md)：那里逐条列出了哪些是在真 Chrome 里量过的，哪些只是在这里断言的。

另外有一条固有局限，写出来而不是藏起来：六道实时门跑的是**无头 Chrome + 固定视口**，只能检查 Host 管道和客户端的纯函数决策。它们**看不到你自己屏幕上的像素**，所以只存在于真实侧栏具体尺寸下的缺陷——比如 [配置](#配置) 里写的加宽带来的可读性折衷——不在它们的能力范围内。

---

## 安装

### 第一步：把包登记进 profile（两个列表都要写）

`dsh plugin add` 只是转发给 pnpm，因此**只写 profile 的 `dependencies`**。
还差第二处登记：包名还必须出现在 profile 的 `dsh.profile.bundles` 列表里。
两处都在 `~/.dsh/profiles/<profile>/package.json`：

```jsonc
{
  "dependencies": {
    "dsh-sidebrowser": "link:<path-to-this-repo>"   // ← 决定 pnpm 链接哪个目录
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@dsh-external/dsh-client-ui-sidebrowser"   // ← 决定 Host 激活哪个包
      ]
    }
  }
}
```

两种写法任选：

```bash
# CLI：只写 dependencies —— bundles 需要你手工补一行
dsh plugin --profile <profile> add link:<path-to-this-repo>

# 或用仓库自带脚本：两处都写，并同步构建产物
pwsh -File scripts/install-local.ps1
```

- `<profile>` 是你的 dsh profile 名，通常是 `desktop` 或 `web`；
- 也可以直接用 git URL 安装（仓库已发布）：`dsh plugin --profile desktop add git+https://github.com/QXingYShu/dsh-client-ui-sidebrowser.git`。
  本包有 `prepare` 脚本，安装时会自动构建 `lib/` —— 但 pnpm 默认可能拦截
  生命周期脚本并提示你批准（`pnpm approve-builds`）；如果装完 `lib/` 是空的，
  插件激活会直接报错。

**不需要手改 `cordis.patch.yml` —— 也请不要自己加 insert 行。** Host 会读
`dsh.profile.bundles`，解析每个 bundle 的 `dsh.bundle.patch`（本包就是
`cordis.patch.yml`），自动把 `insert:` 行并进插件表。插件表按 id 索引：手写一个
**与包自带 id 不同**的行，会让同一个包被**加载两遍**（两套 agent 工具、两个客户端
工厂、两个 Chrome driver）。

**装完必须重启 DSH。** Host 半边（Chrome driver、控制路由、`browser_*` 工具）跑在 Host 进程里，插件进入 profile 的 `node_modules` 后需要重启 Host 才会被认领。之后**刷新一次 Web GUI 页面**让客户端半边重新加载——只刷新页面是不够的，但少了它右侧栏也不更新。

### 手动安装（等价做法，开发者实际使用的流程）

1. **先构建**：`pnpm install && pnpm build`，产物是 `lib/index.js`（Host 半边，ESM）和 `lib/client.js`（客户端半边，一个**惰性 CJS 工厂**：下发的文件只调用 `window.__ModuleLoader__.load({ id, factory })`，所有模块体——包括 CSS 注入——都在加载器 materialize 这个工厂时才执行）；
2. 把**构建后的整个包目录**复制到 profile 的 `node_modules/@dsh-external/dsh-client-ui-sidebrowser/`：

   ```
   ~/.dsh/profiles/<profile>/node_modules/@dsh-external/dsh-client-ui-sidebrowser/
   ```

   注意是带 `@dsh-external/` 这个作用域目录的完整包（要有 `package.json`、`lib/`、`cordis.patch.yml`、`icon.svg`），不是仓库根目录（在本仓库里跑 `pnpm install` 会把它做成 `link:` junction，也就不用复制了）；
3. **确认 `ws` 能被解析。** Host 半边唯一的运行时依赖就是 `ws`。多数 profile 本身就带着它；本仓库的 `node_modules` 里有也可。若解析不到，在该包目录下补一个 `node_modules/ws`，或把它装进 profile。
4. **按第一步把两个列表都登记好**（`dependencies` + `dsh.profile.bundles`）。插件行本身由包自带的 `cordis.patch.yml` 自动并入；如果哪天要覆盖它的配置（禁用、改字段），把覆盖写进 **profile 自己的** `cordis.patch.yml`，并且保持同一个 id（`ui-sidebrowser`）——id 是插件表的键。
5. **重启 DSH。这一步是必须的。** Chrome driver、控制路由和 `browser_*` 工具都跑在 **Host 进程**里——把包复制进 `node_modules` 并不会让正在运行的 Host 认领新插件。只刷新 Web GUI 页面是不够的。

插件是「双面」的：node 侧（exports `.`）在 Host 进程里跑浏览器 driver、控制路由和 `browser_*` 工具；`package.json` 里的 `dsh.client` 声明让客户端侧（exports `./client`）在 Web GUI 里加载，贡献右侧栏 tab 和选区小框。

### 依赖

- 运行时依赖只有 `ws` 一个（CDP 的 WebSocket 客户端）。不需要 Puppeteer / Playwright。
- 本机需要已安装 Chrome 或 Chromium；找不到时也可用 Edge 兜底，也可以在设置里填自定义可执行文件路径。
  - `C:\Program Files\Google\Chrome\Application\chrome.exe`
  - `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`
  - macOS: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`

---

## 使用

### 打开侧边浏览器

在右侧栏的引导页里点 **侧边浏览器**，或在已打开的格子里用它。首次使用时 Host 会拉起 Chrome，此时是无窗口的——桌面上什么都不会弹，页面直接出现在面板里。

**要手动登录 DeepSeek 或完成验证码/安全验证，先把真实窗口叫出来。** 点面板上的 `▣`；agent 则会调用 `browser_window {action:"show"}`。也可以把插件那一行的 `headless` 设成 `false`（见[配置](#配置)）并重启 DSH。插件不会绕过验证码或网站安全检测。切换模式会重启 Chrome，全部标签页会恢复，但未提交文字可能丢失，正在编辑时请先保存。在那个窗口里登录；profile 目录会记住登录态，之后通常不需要再登。用完把窗口收回去即可，页面照旧留在侧边栏里——这个开关是拿同一个 profile 重新拉起浏览器，不会把登录态丢掉。

面板上的地址栏接受完整 URL，也接受快捷名：`deepseek`、`bing`、`baidu`、`youdao`、`google`、`googleTranslate`。

### Agent 工具

工具默认注册到会话的工具注册表里（如果当前部署提供了该注册表；没有的话侧边栏照常工作，只是少了面向模型的那部分）。

| 工具 | 作用 | 返回 |
| --- | --- | --- |
| `browser_open` | 在**新**标签页里打开一个 URL——永远是新的，不会把你当前的页面顶掉——并给它取名字。 | `tabId`、`name`、`owner`、`title`、`url`、`selected`，以及标签页上限触发淘汰时的 `closedOldest` |
| `browser_read` | 读页面的**渲染文本**（`document.body.innerText`），是分页而不是截断。 | `text`、`title`、`url`、`truncated`、`total`、`offset`、`nextOffset`，要求时还有 `matches` / `inventory`；页面出过错时还有 `pageIssues` |
| `browser_act` | 执行一个动作——下面共 19 个——作用于当前选中或你点名的那一个标签页。 | `action`，以及动作之后的 `url` 与 `title`；页面出过错时还有 `pageIssues` |
| `browser_tabs` | 列出、新建、关闭、切换、改名、公开、批量关闭标签页。 | `tabs`（每个带 `id`、`name`、`owner`、`mine`、`title`、`url`、`selected`）、`count`，以及存在这个会话看不见的标签页时的 `hidden` |
| `browser_screenshot` | 把页面（或其中某个元素）截成 Host 上的 PNG，返回**文件路径**（永远不是内联 base64）。 | `path`——Host 文件系统上的路径 |
| `browser_window` | 查询、调出或收起真实 Chrome 窗口，供用户手动登录或完成安全验证。 | `visible`、`running`、`owned`、`restarting`；`show` 还附带交接提示 |

每处 `tabId` 都接受 **id（`tab-3`）或 name（`zhihu-search`）**。

`browser_act` 的动词表，按 schema 顺序：`navigate`、`click`、`doubleClick`、`rightClick`、`hover`、`type`、`key`、`scroll`、`scrollIntoView`、`focus`、`clear`、`select`、`setChecked`、`upload`、`drag`、`wait`、`back`、`forward`、`reload`。

| 工具 | 参数 | 含义 |
| --- | --- | --- |
| `browser_open` | `url`（必填） | 完整 http(s) URL，或 `deepseek`、`bing`、`baidu`、`youdao`、`google`、`googleTranslate` 之一。其他 scheme（包括 `file:` 和 `javascript:`）一律以 `bad-url` 拒绝。 |
| `browser_open` | `name` | 句柄：字母、数字、`_` 和 `-`。其它字符连成一串就压成一个连字符，超过 24 个字符是**截断，不是拒绝**（`"My   Tab!!"` 存成 `My-Tab`，40 个字符的名字存成 24 个）。不填就按站点起名（`bing`，末段是短单词时是 `github-com-repo`）；重名不是报错，而是加 `-2`、`-3`… 唯一会被拒的名字，是压完之后连一个字母或数字都不剩的。 |
| `browser_open` | `shared` | 把这个标签页公开出去，让别的会话可以读、可以点。默认私有。 |
| `browser_open` | `background` | 打开但不把侧边栏切过去（默认 `false`）。 |
| `browser_read` | `tabId` | 读哪个标签页（id 或名字）；不填读当前选中的。 |
| `browser_read` | `maxChars` | 返回字符上限：默认 8000，天花板 200000。 |
| `browser_read` | `offset` | 从第几个字符开始——把上一次读到的 `nextOffset` 传回来就是翻页。 |
| `browser_read` | `selector` | 只读匹配这个选择器的那一个元素，而不是整页。 |
| `browser_read` | `find` | 报告这段文字出现了几次，附几段带偏移的片段。比翻页翻到那段只为确认它还在，便宜得多。 |
| `browser_read` | `includeInventory` | 同时返回标题、链接和表单字段的 selector（默认 `false`）。点击或输入之前值得先来一次：这是「真实 selector」和「猜的 selector」的区别。 |
| `browser_read` | `fromEnd` | 从末尾读取，适合聊天记录、日志和动态 feed（默认 `false`）；使用它时不要同时传 `offset`。 |
| `browser_act` | `action`（必填） | 上面 19 个动词之一。 |
| `browser_act` | `url` | `navigate`：完整 http(s) URL 或快捷名。 |
| `browser_act` | `selector` | `click`、`doubleClick`、`rightClick`、`hover`、`type`、`focus`、`clear`、`select`、`setChecked`、`upload`、`scrollIntoView`、`wait` 的目标，以及 `drag` 的起点。 |
| `browser_act` | `text` | `type`：要输入的内容。`wait`：要等的文字。 |
| `browser_act` | `key` | `key`：`KeyboardEvent.key` 的取值——`Enter`、`Tab`、`Escape`、`ArrowDown`，或一个字面字符。合成的是 keyDown/keyUp 一对事件，所以页面级的按键处理会真的触发。 |
| `browser_act` | `modifiers` | `key`、`click`、`doubleClick`、`rightClick`：形如 `"ctrl"` 或 `"ctrl+shift"` 的组合键。认的词是 `alt`/`option`、`ctrl`/`control`、`meta`/`cmd`/`command`/`win`、`shift`；其他词报 `bad-modifiers`，而不是悄悄变成一个普通按键。 |
| `browser_act` | `button` | `click` 系列：`left`（默认）、`right` 或 `middle`。 |
| `browser_act` | `clickCount` | `click` 系列：默认 1。要双击请用 `doubleClick`，别写 2。 |
| `browser_act` | `x`、`y` | 视口坐标，**代替** selector 使用，可用于 `click`、`hover` 以及 `drag` 的起点。同时给 selector 和坐标的点击会被拒绝：一个目标，或者一个含糊的目标。 |
| `browser_act` | `toSelector`、`toX`、`toY` | `drag`：放到哪里。 |
| `browser_act` | `steps` | `drag`：中间鼠标移动的步数，默认 8——越多越平滑，也越慢。 |
| `browser_act` | `deltaY` | `scroll`：垂直像素数，正数向下，默认 600。 |
| `browser_act` | `options` | `select`：要选中的选项值或选项文字。 |
| `browser_act` | `files` | `upload`：Host 上的绝对路径。每一个都要先在 `agentUploadRoots` 里过一遍，一个字节都还没动的时候就已经判完了。 |
| `browser_act` | `checked` | `setChecked`：`true` 勾上，`false` 取消。 |
| `browser_act` | `submit` | `type`：输入完再按一次回车（默认 `false`）。 |
| `browser_act` | `timeoutMs` | `wait`：默认 8000，天花板 60000。超时是一个答案而不是故障：结果是 `waited: false`，页面还在那儿，可以接着读。 |
| `browser_tabs` | `action` | `list`（默认）、`open`、`close`、`select`、`rename`、`share` 或 `close-mine`。 |
| `browser_tabs` | `url` | `open`：完整 URL 或快捷名。 |
| `browser_tabs` | `tabId` | 要操作的标签页，id 或名字。`close-mine` 时表示唯一要留下的那一个。 |
| `browser_tabs` | `name` | `open` 和 `rename`：给标签页起的句柄。给**用户自己开的**标签页改名，等于把它认领给这个会话——这是 agent 收养一个标签页的唯一途径，也是让改名不至于沦为装饰的那一步。 |
| `browser_tabs` | `shared` | `open` 和 `share`：别的会话能不能读、能不能点这个标签页。不填时 `open` 用插件设置，`share` 把不填当作 `true`。 |
| `browser_tabs` | `background` | `open`：打开但不切侧边栏（默认 `false`）。 |
| `browser_screenshot` | `tabId` | 截哪个；不填截当前选中的。 |
| `browser_screenshot` | `selector` | 只截匹配的元素，而不是整页。 |
| `browser_screenshot` | `fullPage` | 截整个可滚动页面（默认 `false`）。 |
| `browser_screenshot` | `scale` | 缩放系数，0.2–1，默认 0.5；超出范围是夹到边界，不是拒绝。 |

标签页是**有名字、有归属**的东西，不只是一个 id：id 是机器用的键，name 是模型能从请求里猜出来、也能在拒绝里复述的句柄，而 owner 是把一个会话挡在另一个会话页面之外的那一层。完整契约——归属矩阵、数量上限、上传白名单——在 [docs/AGENT-TAB-CONTRACT.md](docs/AGENT-TAB-CONTRACT.md)。

几个刻意的设计选择：

- **没有 raw `eval` 工具，也没有接受任意 JavaScript 的路由。** 唯一的求值端点是 `POST /api/sidebrowser/eval-safe`，它接受十一个具名操作：`click` / `type` / `key` / `scroll` / `hover` / `scroll-into-view` / `focus` / `clear` / `select` / `set-checked` / `read`。每个操作都映射到一个 driver 方法，而那个方法的页面函数是**插件自己写死的字面量**，调用方传进来的值一律经 `Runtime.evaluate` 的 `args` 以序列化方式送入，永远不会被拼接成代码。在用户已登录的浏览器里执行任意 JS，等于把页面内容变成注入向量——这条线插件不越。**`upload` 是这条路由点名拒绝的那一个操作**，尽管 driver 本身会做：这条路由在面板的 origin 里谁都能打到，而上传是把本机文件读进页面，所以一个被攻陷的客户端泄的是磁盘而不是页面。上传只存在于 agent 工具那条路上，并且要先过上传白名单。
- **失败的请求会挂在「引起它的那个回答」上，字段叫 `pageIssues`。** 页面报了失败请求（HTTP 4xx/5xx，带方法、url、状态码和响应体前 2048 字符）、控制台报错，或弹出对话框时，接下来那次 `browser_act` / `browser_read` 会多带一个可选键把它们列出来。页面正常时这个键**整条都不出现**，不是空对象——常见情况不该为这个功能付钱。对话框既被记录也**被自动接受**：一个没人按掉的 `alert` 会把 renderer 停在那条语句上，卡死的页面会让之后每一次调用都超时，而不是给出答案。这个能力存在的理由是：B 站投稿那次返回 HTTP 412、响应体里写着 `{"code":244001}`，没人去读，于是失败被误判成「无头浏览器风控」——页面早就把原因说清楚了。每次回答最多取三条响应体；页面自己取消的请求不算失败，因为被覆盖的搜索是页面在正常工作。
- **拒绝是返回值，不是异常。** 「这个页面需要登录」这类域内拒绝以 `ok:false` 的结构化结果返回，模型应该据此告诉用户，而不是当作内部故障去重试。常用 code：`no-browser`、`bad-url`、`selector-not-found`、`tab-not-found`、`no-tab`。
- **拒绝不会把它保护的东西复述一遍。** 针对别的会话私有标签页的拒绝只带 code 和出路，刻意不带那个标签页的标题或 URL——把标题回过去，泄露的正是这条规则存在的理由。
- **归属类拒绝会说清是谁的、该怎么走。** `tab-not-yours` 出现在三种场合：关用户自己开的标签页、碰别的会话的标签页、导航或关闭一个「已共享给你」的标签页；消息里总会说明它属于谁、以及该改做什么（「open your own tab for that page」）。`bad-tab-name` 会告诉你它要的形状（至少一个字母或数字、最多 24 个字符），而不是只丢一个「不行」。
- **表单类动作按页面的事实拒绝，不按模型的想象。** `option-not-found` 表示那个 `<select>` 里没有这个值或这段文字；`not-checkable` 表示那个元素不是复选框或单选框；`bad-modifiers` 表示组合键里有一个词根本不是修饰键——否则就会出现「本想按 ctrl+n，结果页面收到一个 n」这种没人看得见的失败。
- **上传只是工具动作，也只存在于工具里。** 没有 `/upload` 路由，所以一个页面（或任何能碰到回环路由的东西）没法把路径塞给这个插件。`browser_act {action:"upload"}` 是唯一入口，而它在归属检查之前、在打开任何文件之前，先把每条路径对照 `agentUploadRoots` 过一遍。code 有 `upload-not-configured`、`upload-not-found`、`upload-not-absolute`、`upload-outside-roots`、`upload-not-a-file`，每种拒绝都会把「本来接受哪些根目录」列出来。
- **只允许 http/https。** `file:`、`javascript:` 等 scheme 一律拒绝。
- **截图返回路径而非图片数据。** 一张 base64 PNG 是几 MB，放进会话记录会污染之后每一次上下文窗口；写到临时文件并返回路径，模型要用时自己去读。

### 选中文本小工具

在对话里选中文字，旁边的小框提供：

- **AI 解释** —— 通过 DeepSeek 网页版提问（不是 API）。插件会确认主机浏览器已连接、切到 `chat.deepseek.com`、等页面挂载后逐个尝试候选输入框选择器把提问打进去、回车提交，然后轮询页面文本直到回答停止增长，再把最后一条回答切出来。一个词和一段话会用不同的提问方式；选区被包在 `<selection>` 里，避免选中的文字本身被当成指令。
- **翻译** —— 走翻译站，按选区的形状分流。默认的 `translationEngine: auto` 下，单个**词**走**有道词典**（`dict.youdao.com`，词典能给出一个词的释义、音标和例句），**句子**走 **Bing 翻译**——有道的句子翻译器没法通过 URL 参数把整句话带过去。在设置里固定成 `youdao` / `bing` / `baidu`，则不管选区是什么都只用那一个站点。

  站点只要渲染出来了，这条路就到终点：译文就在侧边栏里，小框会告诉你用的是哪个站点。这是刻意的——过去页面是按「长度够不够」来判定的，于是渲染出来了但没解析出足够长字符串的站点会被当成失败，回退逻辑于是**把你正在看的那个页面导航走**，换成 DeepSeek 登录页。现在只有完全读不出任何文字的站点才会回退到 DeepSeek 网页版。
- **复制**。

小框是防御式的：主机浏览器没连上、未登录、找不到输入框、90 秒内没等到回答、Host 路由失败，都会显示一句用户能照做的提示，而不是一个空白的答案框。未登录的对话页**大约 6 秒**就会被认出来，而不是一直等到超时：这种页面照样会渲染一个输入框，于是提问能打进去、回车也被吞掉，桥接层会盯着这段提问有没有变成对话里的一轮——没变就直接报「需要登录」，而不是让你盯着一个按不动的按钮。**「没读到」永远不会被当成「这就是模型的回答」展示出来**——这两者的区别很重要：前者是用户去修登录，后者是 misinformation。

---

## 配置

设置存在**本插件自己在 profile 里的那一行**（entry id `ui-sidebrowser`）——是 Host 侧配置，**不是**存在浏览器 localStorage 里的。这样设置跟着 profile 走，换机器也在；同一个值（目标语言、翻译引擎）也就能同时被 DeepSeek 网页版桥接和翻译站路径读到。

**这些设置现在是真的生效了。** Host 会在 `GET /api/sidebrowser/config` 上给出它解析出的设置，客户端启动时读一次。客户端过去是从一个 `configForms` 服务读设置的——已发布的 DSH 包里没有任何一个提供它，于是每个设置都静默地退回客户端自己编译进去的默认值，你选过的翻译站点、设过的抓帧间隔其实都不起作用。下面这条路由才是真正存在的通道：schema 和 volatile 字段都归 Host 所有。

插件还会把一张**设置卡片**注册进 `settings.section` 座位。已发布的 DSH 包（截至 `dsh-client-ui-*` 0.2.0-rc.2）都**不声明**这个座位，所以今天卡片不会渲染——目前请通过 profile 的 `cordis.patch.yml` 改配置（见下）。这个注册是安全的贡献：哪天某个 Host 声明了该座位，卡片无需改代码就会出现。

卡片是「暂存—保存」式的：你输入的内容先留在草稿里，点「保存」才作为一次带版本校验的原子写入提交。输入过程中不会逐字落盘。

Host 侧的 `Config`（`src/index.ts` 里的 schema）是这些字段的唯一事实来源：

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 总开关。关掉后路由和工具都不再挂载。 |
| `executablePath` | string | `''` | 自定义浏览器可执行文件路径。留空则依次探测标准 Chrome / Chromium / Edge 位置。 |
| `port` | number | `0` | 固定 CDP 调试端口。`0` 表示由系统分配一个空闲端口（默认，避免和第二个 dsh profile 或已有的调试浏览器冲突）。 |
| `userDataDir` | string | `''` | Chrome profile 目录。留空则用临时目录下按用户命名的稳定路径。 |
| `headless` | boolean | `true` | 是否无窗口启动。默认打开：页面留在侧边栏里，不会有东西挡在对话前面。设成 `false` 可以把真实窗口叫回来（比如手动登录时）；这需要重启 DSH，而 `POST /api/sidebrowser/window` 是不用重启的同一个开关。 |
| `captureIntervalMs` | number | `1000` | 抓帧间隔（**毫秒**），范围 250–10000。 |
| `captureScale` | number | `0.5` | 截图缩放系数，范围 0.2–1。 |
| `selectionPopup` | boolean | `true` | 是否显示选中文本小工具。真的生效：关掉后选区旁不再浮出小框。 |
| `autoReveal` | boolean | `true` | 是否自动展开右侧栏。你点「翻译」或「AI解释」、以及模型调用 `browser_*` 工具操作网页时，自动把侧边浏览器弹出来；关掉后右侧栏只在你手动点左下角按钮时才出现。**左下角按钮旁边有一个开关直接管它**，设置卡片里是同一个字段。 |
| `agentTools` | boolean | `true` | 是否注册 `browser_*` 工具。真的生效：关掉后模型拿不到浏览器能力，但侧边栏照常可用——这正是「要浏览器但不要模型控制权」的场景。 |
| `defaultUrl` | string | `https://chat.deepseek.com/` | 新标签页默认打开的地址，必须是 http(s)。 |
| `shortcuts` | string | `''` | 快捷入口网址，每行一条 `名称 网址`。**保留，但面板里已经不再显示这一行按钮** —— 是应用户要求删掉的。字段留着，是为了你已经填过的内容不会从设置里凭空消失；直接在面板地址栏输网址就行，裸域名和搜索词都认。 |
| `targetLanguage` | string | `zh-Hans` | 翻译目标语言，BCP 47 标签。 |
| `translationEngine` | string | `auto` | 「翻译」优先用哪个翻译站。`auto` 不是某一个站点：单个词走有道词典，句子走 Bing 翻译；`youdao` / `bing` / `baidu` 则把任意选区都固定到那一个站点。 |
| `agentTabCap` | number | `8` | 一个会话最多同时占几个标签页，0–20，`0` 表示不设上限。Host 收不到「某个会话结束了」这种事件，所以那一刻没法回收标签页——这个上限限住的是「一个从不关标签页的模型」对你那条标签栏能造成的破坏：每当它开的标签页超出上限，就关掉**它自己**最旧的那一个。默认 8，是因为一次调研跑得开，而条数仍在一眼看得过来的范围内。 |
| `agentUploadRoots` | string | 空 | `upload` 允许取文件的目录，用 `;`、`,` 或换行分隔。**留空则拒绝一切上传。** 冒号刻意**不是**分隔符：在 Windows 上它是每个绝对路径的一部分，拿它来切会把 `E:\work` 切成 `E` 和 `\work`。 |
| `agentTabSharing` | boolean | `false` | agent 开出来的标签页是否默认公开给别的会话。默认关，因为另一个默认值**失败时不发声**：两个 agent 同时干活，会各自读到对方正在看的页面，包括你登录着的那些。 |

**抓帧间隔的单位陷阱**：Host 存的是**毫秒**（`captureIntervalMs`），设置卡片里显示和编辑的是**秒**。卡片在自己的两个边界上换算，外部代码不用知道这件事——但你如果直接编辑 `settings.yaml`，写的是毫秒。

**加宽的折衷：为什么页面会被排得比侧栏更宽。** 窄侧栏会比一些站点的舒适最小宽度还窄。当 Host 报告页面溢出面板超过一个滚动条的宽度时，面板会把页面**排宽**——最多 `MAX_LAYOUT_WIDTH_PX`（1280 CSS 像素）——再把画面缩回侧栏里。高度按**同一倍数**缩放，所以宽高比始终等于盒子，`object-fit: fill` 不可能造成形变。这个机制存在的意义，是让宽页面按站点本来的样子显示，而不是塌成一列手机布局加一条横向滚动条。

代价是真实的，值得知道：**被加宽的页面字更小。** 实测，在 564px 宽的侧栏里、页面正文字号 14px 时：按盒子宽度排版时屏幕上是 14.0px；加宽到 960 是 8.2px；加宽到 1280 是 6.2px。所以加宽是一笔真实的交易——**横向还原度换可读性**。侧栏更宽时同一个页面需要的加宽更少（在 750px 时，960 对应 10.9px），而本来就放得下的页面永远不会被加宽。

布局宽度**双向跟随你的侧栏**：它永远不会窄于面板盒子（那会把画面放大成糊的），而 1280 这个上限只在**页面自身的需要**驱动加宽时生效——侧栏拖到比 1280 还宽时，页面就按侧栏自己的宽度排版。页面一旦要到了空间就不会再被收回，所以你把侧栏拖进拖出不会让页面反复重排、来回抖。`MAX_LAYOUT_WIDTH_PX` 目前在 `src/client/panel/live-surface.tsx` 里是个常量而非设置项：要变成设置项需要一个 Host schema 字段，那里的注释已经把它标成"那个字段存在时唯一要改的一行"。

**改动生效方式**：所有字段都是 volatile 的，改完就地提交，不会重挂插件、不会杀掉你正在用的 Chrome。但 `executablePath`、`port`、`userDataDir`、`headless` 这四个影响启动的参数是在 driver 构造时读取的，要让它们生效需要**重启 DSH**——这是刻意的，在活着的 Chrome 底下换配置会把你那个窗口变成孤儿。`headless` 有一个例外出口：`POST /api/sidebrowser/window`，它拿同一个 profile 目录在另一种模式下重新拉起浏览器；这之所以安全，是因为登录态存在 profile 里，而不是存在窗口里。

### Host 控制路由

插件在 `/api/sidebrowser` 前缀下注册路由，供客户端同源调用。每一个都要通过信任围栏：**必须是回环 socket**、**回环 Host 头**、**Origin 相等或 `sec-fetch-site` 非 cross-site**，并且至少带一个浏览器来源标记（`sec-fetch-site: same-origin`、一个 `Origin`，或 Host 的浏览器认证 cookie），裸 `curl` 会被 403。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/config` | Host 解析出的插件设置，客户端半边在启动时读它 |
| GET | `/state` | 当前浏览器快照（attached / loading / title / url / 当前 tab）+ 可用快捷名 |
| POST | `/window` | 显示（`{"show": true}`）或收回（`{"show": false}`）真实 Chrome 窗口；用同一个 profile 目录重新拉起 |
| POST | `/navigate` `/back` `/forward` `/reload` | 导航与历史 |
| GET | `/tabs`；POST `/tabs/open` `/tabs/close` `/tabs/select` | 标签页。列表返回完整的标签页记录——`id`、`name`、`owner`、设置了就有的 `shared`、`url`、`title`、`selected`——而 `name` 就是所有面向 agent 的参数可以拿来顶替 id 的那个句柄，所以标签条画出来的字和工具寻址用的字是同一个。`/tabs/open` 还接受可选的 `name` 和 `shared`；从面板条上开出来的标签页**不带 owner**——只有 agent 工具会盖上这个戳，因为你自己开的标签页就是你的 |
| POST | `/tabs/rename` | 给标签页换名字（`tabId` 和 `name` 都必填，缺名字是 `tab-name-required`）。回答里带上那个标签页，所以标签条不用再发一次 `/tabs` 才能重绘 |
| POST | `/tabs/share` | 把标签页公开给别的会话，或收回（`tabId` 和 `shared` 都必填，缺 `shared` 是 `shared-required`）。`shared` 是必填而不是有默认值：这是一个隐私开关，而一个缺字段却悄悄答 `true` 的默认值，会是这里唯一一个没有任何可见症状的失败 |
| POST | `/screenshot` | 单次截图（`fullPage`、`scale`）。这里 `scale` 默认 1，而工具那边默认 0.5：面板平时是拿画质换带宽，而一次明确的截图请求就是在要那张图 |
| POST | `/client-report` | 客户端半边的自我陈述，和 Host 自己的帧 id 存在一起，这样两边的说法不一致时能在一个地方看见 |
| GET | `/client-report-state` | 把那份报告读回来。单开一条路径，是因为路由表按路径索引，同一个路径上放一个 GET 和一个 POST 只会留下一个能到达 |
| GET | `/reveal` | agent 驱动浏览器活动的单调计数器，外加它属于哪个会话；**收起的**面板轮询它，数字一动就展开。刻意做成这里最便宜的一条路由——两个内存里的值，不碰 driver、不调 `snapshot()`、不做任何浏览器 I/O——所以它没有可能让一个正在关闭的面板攥着 socket 的 await |
| GET | `/frame` | 变更检测后的实时帧：页面没变就只回元数据、不带 payload。它还接受一个可选的 `?have=<frameId>`——客户端手里最新的那一帧的 id——这样在 Host 首次抓帧之后才挂载的面板，会拿到自己缺的那一帧，而不是收到一条关于「它从没见过的那一帧」的「未变更」。changed 分支除了图片还带上 `url` / `title` / `frameId` / `capturedAt` |
| POST | `/text` | 页面文本。接受 `maxChars`、`offset`（拿上一次读到的 `nextOffset` 接着翻，长页面就能一页页读）、`selector`（只读某一个元素）、`find`（报出某个子串出现在哪，而不必把整页拿回来）、`includeInventory`、`fromEnd`（截断时保留结尾而不是开头——聊天里最新的一轮在底部）以及 `tabId`。回答里带 `total` / `offset` / `nextOffset`，所以翻页是精确的而不是估的 |
| POST | `/click` `/type` `/key` `/scroll` | 输入操作 |
| POST | `/eval-safe` | 十一个具名操作（click / type / key / scroll / hover / scroll-into-view / focus / clear / select / set-checked / read），**不是**任意求值。`upload` 在这里是刻意拒绝的——它是唯一一个能把「来自面板 origin 的请求」变成「读本机文件」的动词——只存在于 `browser_act` 那条路上，并且要先过上传根目录 |

---

## 隐私与安全

请认真读这一节。这个插件的能力很强，相应的责任也在你。

**它能做什么**

- **读取页面上的一切。** `browser_read` 返回当前页面的渲染文本。你让它打开什么，它就能读到什么——包括你登录后的私人页面。
- **在你的页面上点击和输入。** `browser_act` 可以点按钮、往输入框里打字、按回车提交表单。这意味着它能代表你做出任何网页上的动作。
- **在真实浏览器里操作。** 它驱动的是你本机上一个真实的 Chrome，用的是真实 profile 和你真实的登录态。窗口默认是藏起来的；把它叫出来，你就能全程看到它在做什么。
- **往页面上传文件。** 这是这里唯一一个把数据**搬出这台机器**的动作：`browser_act {action:"upload"}` 把 Host 上的文件交给一个远程页面，而具体交哪个文件是模型决定的。所以它被允许的目录围住了（`agentUploadRoots`）；路径在碰到页面之前就被判完，对照的是文件的**真实**位置而不是写下来的那串字符。

**它不会做什么**

- **不发往任何第三方服务。** 除了你主动打开的那些网站本身，没有任何数据被发送出去。唯一的运行时依赖是 `ws`，用来连你自己机器上的 Chrome 调试端口。
- **不执行任意脚本。** 没有 `eval` 工具，也没有接受任意 JavaScript 的路由。唯一的求值端点是 `/eval-safe`，它接受十一个具名操作（`click` / `type` / `key` / `scroll` / `hover` / `scroll-into-view` / `focus` / `clear` / `select` / `set-checked` / `read`）；每个都映射到 driver 的一个方法，而那个方法的页面函数是插件写死的字面量，调用方的值通过 `Runtime.evaluate` 的 `args` 以序列化方式传入，永远不会被拼进代码里。对 `upload` 它刻意回 `unknown-operation`：driver 会做，但这条路由在面板的 origin 里谁都能打，而上传就是一次挂着页面的磁盘读取。
- **不碰你的日常浏览器。** 它用的是一个独立的 Chrome profile 目录，不会读你平时的浏览记录、Cookie 或已登录的其它站点。

**你需要知道的边界**

- **登录态是持久的。** 专用 profile 目录里的 DeepSeek 登录会一直保留，直到你删掉那个目录——窗口开关也不例外，它是用同一个目录重新拉起浏览器的。目录默认在临时目录下（`<tmp>/dsh-sidebrowser-<用户名>`），也可以用 `userDataDir` 指到你自己的位置。想彻底清除登录态，删掉那个目录即可。
- **插件卸载时会关掉它启动的 Chrome。** 这是有意为之：留一个开着调试端口的浏览器在后台不是好结果。
- **上传的边界是目录，不是文件。** 白名单写的是目录，把它指向一个专用文件夹，不要指向你的用户目录或磁盘根——目录里的所有东西都在边界内。留空则拒绝一切上传（这是更严的那个设置）。路径先按字面判一次、解析完链接再判一次，所以 `..` 和一个指向外面的符号链接都会失败。
- **控制路由只能本机调用。** 回环 socket + Host/Origin 校验 + 浏览器标记这三道检查一起挡住远程和跨站访问。但这仍然是一个「能操作已登录浏览器」的端点，请不要把它暴露到局域网或公网。
- **截图是明文的。** 侧边栏里的实时画面就是主机上那个浏览器在显示的一切；如果那个页面上有敏感信息，截图里就有。

**建议**

- 不要用它在打开着敏感数据的页面上跑 agent，除非你确认过那个模型会做什么。
- 想分层收紧权限时：`agentTools: false` 保留侧边栏但不给模型浏览器能力；`selectionPopup: false` 关掉选区小框；`enabled: false` 整个关掉。彻底移除则用 `dsh plugin --profile <profile> remove` 卸载插件——注意它**只删 `dependencies` 条目**，`dsh.profile.bundles` 里的列表项需要手工删掉，否则 Host 还会在下次启动时尝试加载这个已经不存在的包。
- 定期检查你的 DeepSeek 网页版对话历史——「AI 解释」走的是真实对话，会留下记录。

---

## 开发

```bash
pnpm install
pnpm build       # tsdown：Host 侧输出 ESM，客户端侧输出被 loader 包起来的 CJS
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest run
pnpm verify:real # 驱动**真实 Chrome** 与**真实页面**（见下）
```

### 用真实浏览器验证

下面每一道门都会在一个**独立的一次性 profile** 里启动真实 Chrome、走真实 CDP、逐项打印
`PASS`/`FAIL` 和实测数字。默认全部无头。

```bash
pnpm run verify:bundle        # 客户端 bundle 的 loader 信封、模块形状、注入表、标签身份
pnpm run verify:real          # 40 项 —— browser_* 工具与 DeepSeek 网页版桥接
pnpm run verify:agent-tabs    # 64 项 —— 标签页命名、归属矩阵、上限与 close-mine，在真 Chrome 上走工具
pnpm run verify:act-actions   # 121 项 —— 19 个动作动词与归属矩阵，在真 Chrome 上跑
pnpm run verify:live          # 17 项 —— 实时传输端到端
pnpm run verify:live:fetch    # 16 项 —— 长轮询传输
pnpm run verify:live:quality  # 24 项 —— 分辨率、闪跳、节奏、JPEG 质量
pnpm run verify:live:aspect   # 24 项 —— 画面宽高比等于面板盒子宽高比
pnpm run verify:live:flicker  # 静止页面会停止产帧
pnpm run verify:live:latency  # 帧的端到端延迟
pnpm run verify:deepseek-web  # 离线 44 项，`SIDEBROWSER_LIVE=1` 时 50 项
```

改 `browser_*` 工具之后跑 `verify:real`；改标签页命名、归属、上限或 `close-mine` 之后跑 `verify:agent-tabs`；动过任何一个 `browser_act` 动词或它背后那道权限检查之后跑 `verify:act-actions`；改实时画面相关的东西之后跑 `verify:live:*`。

`pnpm run verify:real` 直接 import 生产代码里的 driver、`browser_*` 工具和 DeepSeek 网页版桥接，
启动真实 Chrome，对着真实页面跑 **40 项断言**：

| 范围 | 它证明了什么 |
|---|---|
| `browser_open` / `browser_read` | 新标签页确实被创建；读回的是渲染文本，外加表单和链接的**真实选择器** |
| `browser_act` | 打字与点击真的改变了页面 DOM；滚动真的移动了视口；`file:` 地址被拒绝而不是照做 |
| `browser_tabs` | 列出 / 切换 / 关闭都生效，关掉的标签会离开标签条；`chrome://` 空白页从不被跟踪 |
| `browser_screenshot` | PNG 真的落盘且非空 |
| AI 解释 | 找到输入框、打字、回车、等待流式回答，取出的文本是**模型的回复**——既不包含你的提问，也不带模型标签 |
| 翻译 | 站点带着待译文本被打开、译文留在页面上、并如实报告用的是哪个引擎 |

这张表对自己的年纪是诚实的。`verify:real` 早于归属模型，也早于大部分动词：19 个 `browser_act` 动作里它只驱动了三个（`type`、`click`、`scroll`），而它的 `navigate` 是一次拒绝，不是一次导航。标签页命名、归属矩阵、标签页上限和 `close-mine` 归 `verify:agent-tabs`——**实测 64/64**，无头，跑在自己的临时 profile 里。动词表归 `verify:act-actions`——同样方式**实测 121/121**——它把其中十五个动词逐个驱动到自己拥有的那个页面上——那页面会记下每个动词对它做了什么——再让另一个会话在一个私有标签页上把这十九个动词全试一遍，事后那个页面一个字节都没变。还有四个动词就页面而言仍只有 spy 断言（`select`、`setChecked`、`key`、`upload`），[`docs/VERIFICATION.md`](docs/VERIFICATION.md) 把它们逐条分开记着，而不是让一道绿灯的门盖过去。

`verify:live:quality` 与 `verify:live:aspect` 是专门看守"画面被拉伸"这条用户最响的抱怨的。
`verify:live:aspect` 里**故意放了一个对照项**：把旧 bug 的那对尺寸（加宽后的宽 + 原高，
`1280 × 900` 塞进 `564 × 900` 的盒子）喂给编码器，量出 **+126.95% 形变**，并断言自己的算术
会把它判为 FAIL。这个对照项就是这些断言不会变成空跑的原因——**一道不可能失败的门证明不了任何事**。

插件自身代码没有任何 mock；只有页面是本地替身——真实站点需要账号，也不该被测试驱动。
`SIDEBROWSER_CHROME` 可指定别的浏览器。`SIDEBROWSER_HEADLESS=0` 会**真的在你屏幕上弹出窗口**——
它是给人手工观察用的，`docs/SESSION-HANDOFF.md` §12 记录了默认为什么必须保持无头。

### 目录结构

```
src/
  index.ts                  Host 装载入口：配置 schema、单例守卫、effect 生命周期
  browser/
    cdp-client.ts           最小 CDP WebSocket 客户端（只依赖 ws）
    driver.ts               有状态控制器：启动 Chrome、持有 tab、把意图翻译成 CDP 调用
    screenshot-stream.ts    定时抓帧 + 变更检测 + 单帧保留（实时投屏不可用时的回退路径）
    screencast-bridge.ts    实时投屏源：持有一条 Chrome screencast，跟随标签切换，向订阅者分发帧
    tab-name.ts             标签页名字：给 URL 起 slug、24 字符上限、重名后缀。纯字符串处理（不 import BrowserError，否则 driver.ts 和本文件会互相 import）
  host/
    routes.ts               /api/sidebrowser 控制路由与信任围栏
    live-gateway.ts         /api/sidebrowser/live 的 WebSocket：帧分发、输入转发、视口锁定、连接计数
    agent-tools.ts          6 个 browser_* 工具
    tab-policy.ts           归属矩阵收敛成一个函数：自己的 / 用户的 / 别的会话的标签页，按权限逐条判定
    upload-guard.ts         上传白名单，判两次（先字面，再 realpath）。纯函数，所以符号链接逃逸和前缀相邻这两种情形不用开浏览器就能测
  client/
    index.ts                客户端插件入口（无 JSX，转发 surfaces 的导出）
    surfaces.tsx            所有注册：tab 类型、正文、标题、菜单项、页脚行、设置卡片、选区小框宿主
    panel.tsx               侧边栏面板（地址栏、导航、文本开关、实时画面、标签页条）
    panel/
      live-surface.tsx      可交互画面：视口握手，以及指针/滚轮/键盘转发
      use-live-frame.ts     轮询帧，以及取代它的 live socket 与长轮询
      use-browser-state.ts  面板的浏览器状态订阅
    selection.ts            选区识别（词 / 句）与位置计算
    selection-host.tsx      跨整个文档的选区监听
    selection-popup.tsx     小框本体
    settings-card.tsx       设置卡片，以及写入路径：Host → 配置表单 → 本浏览器
    shortcuts.ts            保留的 `shortcuts` 设置的解析与校验
    api.ts                  类型化的路由客户端，永不抛未处理异常
    deepseek-web.ts         通过 DeepSeek 网页版提问 / 翻译（防御式抽取）
    locales.ts              中英双语文案
tests/                      vitest：driver、截图流、选区判定、配置默认值
```

架构上有三条边界值得记住：**Host 半边拥有 Chrome 进程，客户端半边只是它的一层同源异步视图**；**插件按需启动浏览器**——第一次用到才拉起；以及**两侧注册的是两个不同的 tab kind**（`browser` 与 `sidebrowser-cdp`），所以不会互相覆盖。

---

## 致谢

感谢 DeepSeek Harness 提供这套插件 API（尤其是右侧栏的两阶段 tab 注册机制）和文档化的 bundle 安装方式。本插件只是它公开接口上的一个实现。

---

## 许可

[MIT](LICENSE)
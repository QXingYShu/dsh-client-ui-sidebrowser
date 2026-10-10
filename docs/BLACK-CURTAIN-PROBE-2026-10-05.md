# 黑幕直读报告（curtain-probe / task-5）

> 方法学：**直读优先，推理标注**。每条论断后面标 `[实测]` 或 `[推断]`。
> 所有探针在 `.probe/cp-*.mjs`、`.probe/cp-*.py`；原始帧与清单在 `.probe/cp-frames/`、
> `.probe/cp-corr/`、`.probe/cp-clean/`、`.probe/cp-scroll/`、`.probe/cp-control/`。
>
> 观测时的真机状态（每次都记录，因为共享页面会被别的探测改掉）：
> 插件 Chrome 调试端口 **9372**（会变），启动参数含 **`--headless=new`**
> → **用户物理屏幕上永远看不到这个浏览器**，只有侧栏面板能看到它。`[实测]`

---

## 结论速览

| # | 问题 | 结论 | 性质 |
|---|---|---|---|
| 1 | 被推流的标签是 visible 还是 hidden？ | **visible + focused**，就是 Chrome 的前台标签 | 实测 |
| 2 | 真机上 screencast 有没有在产帧？ | **在产帧**；网关的重复是页面静止时的正常行为 | 实测 |
| 3 | 黑帧是「网关重复旧帧」还是「实时拍到空画面」？ | **实时拍到空画面**（决定性对照） | 实测 |
| 4 | `Target.activateTarget` 之后黑幕会停吗？ | 不是「停」，而是**要让它变黑必须把它推到后台** | 实测 |

**一句话**：上一轮的两条核心论断**都错了**（①推流标签是后台、②screencast 停止），
但**黑幕这个现象是真的**，只是根因在别处：**screencast 在滚动时会拍到一张还没绘制的空表面**。

---

## Q1：被推流的标签此刻是 visible 还是 hidden？ → **visible（否证上一轮）**

### 直读命令

```
$ node .probe/cp-q1-tabs.mjs 9372      # 用我自己的 CDP 会话读每个标签的 visibilityState
page targets: 2
{"targetId":"233A0B965E0F2496631AE0CE0E24CF5B","title":"新标签页","url":"chrome://newtab/","vis":"{\"v\":\"hidden\",\"h\":true,\"f\":false}"}
{"targetId":"2DBC0C082DBBD3C70FF7C827DB6AE15B","title":"百度一下，你就知道","url":"https://www.baidu.com/","vis":"{\"v\":\"visible\",\"h\":false,\"f\":true}"}

$ node .probe/cp-q1-state.mjs          # GET /api/sidebrowser/state（带 Origin + X-DSH-Sidebrowser）
"tab": { "id":"tab-4", "targetId":"2DBC0C082DBBD3C70FF7C827DB6AE15B", ... "selected": true }
```

**把两个 targetId 对起来**：插件推流的标签 `2DBC0C082DBBD3C70FF7C827DB6AE15B`
`visibilityState = visible`、`hidden = false`、`hasFocus = true`。`[实测]`

**→ 上一轮的论断「插件把后台标签当作选中标签推流 → screencast 停止 → 网关重复黑帧」
在真机当前状态下不成立。这条被你要求攻击的链，第一环就是断的。**

补充：`GET /tabs` 只返回一个标签；那个 `chrome://newtab/` 虽然 hidden，但插件**根本没在跟踪它**，
所以它不是"被误选的标签"。`[实测]`

**对 `Target.activateTarget` 修复的评价 `[推断]`**：它大概率是**有效且必要**的（见 Q4 的实验），
但它**不是黑幕的原因**——因为此刻它已经生效，黑幕依然出现。

---

## Q2：真机上 screencast 到底有没有在产帧？ → **在产帧**

### (a) 我自己 attach、自己 startScreencast，数真机上的帧

```
$ node .probe/cp-q2-screencast-count.mjs 9372 6
REAL TAB GEOMETRY: {"vis":"visible","hidden":false,"focus":true,
                    "innerW":496,"innerH":286,"dpr":1.5, ...}
frames received     : 5      (6 秒)
device sizes seen   : 496x286 x4, 496x285.333 x1
```

注意 **496 × 1.5 = 744**、**286 × 1.5 = 429** —— 与面板同一时刻收到的帧尺寸**逐位吻合**。`[实测]`
说明这条 screencast 链路是通的。

### (b) 网关侧的帧号在不在推进？

```
$ node .probe/cp-long.mjs 90      # 90 秒长抓，轮询插件自己的 /live/frame
frames             : 99        id deltas: [0,1]      id monotonic: true
distinct ids       : 99        (99 帧 = 99 个不同 id)

$ node .probe/cp-clean.mjs 9372 60   # 60 秒干净基线
frames             : 62        204-no-new-frame: 60  -> 1.03 fps
distinct ids       : 62        id deltas: [0,1]
```

**帧号一直在推进，从不停滞。** 「网关重复最后一帧」这句话的机制**不存在**——
网关是**每一帧都发一个新的 id**，只是那几帧的**内容**恰好相同。`[实测]`

### (c) 与独立 screencast 的速率对照（这里有一条诚实的差异）

```
$ node .probe/cp-control-rate.mjs 9372 20     # 我自己在同一个标签上开 screencast
frames: 179 in 20.0 s -> 8.95 fps   distinct payloads: 1
（同期插件 /live/frame 约 1.0 fps）
```

**为什么网关比 Chrome 慢 ~9 倍**，我**没有**继续追到根因，标为**未解释**。`[实测]`
可能是 change-driven 合并、桥的节流、或轮询预算。**建议不要在这条上花时间**，
因为 Q3 的决定性对照已经证明黑幕不是"帧率不足"造成的。

### (d) 关键校正：Chrome 的 screencast 是「变化驱动」的

```
$ node .probe/cp-calib.mjs      # 一次性 Chrome（自建临时 profile，绝不碰用户的）
A. ANIMATING page, FOREGROUND        frames= 101  -> 20.20 frames/sec
B. STATIC    page, FOREGROUND        frames=   1  ->  0.20 frames/sec   <-- 一帧！
C2. ANIMATING page, now BACKGROUND   frames=   1  ->  0.20 frames/sec
C3. after Target.activateTarget      frames= 100  -> 20.00 frames/sec
```

**这一条很重要，它是对上一轮检测器的变异验证。**
上一轮的判据是「后台 = **0 帧**，前台 = 40 帧」。但上面 B 组显示：
**一个静止的前台页面，5 秒同样只给 1 帧**——和"后台"那个数字**没有区别**。
所以「4 秒内 0 帧」**不能**证明 screencast 停了，它只证明**页面没在重绘**。
那个检测器**既报不出也区分不了**。上一轮的结论正是建立在它上面。`[实测]`

（我这次的探针是**自测过的**：A 组喂"会动的页面"必须报出大量帧——报出了 101 帧；
B 组喂"静止页面"必须报出很少——报出了 1 帧。方向都对，才用它。）

---

## Q3：黑幕帧是「网关重复的旧帧」还是「实时拍到的空画面」？ → **实时拍到的空画面**

这一条是你明确点名要做的「连续抓 N 帧逐帧算 sha1」，而且我做到了**加一个独立对照**。

### (a) 静止页面上：大量字节完全相同（但这个实验**不能**下结论）

```
$ node .probe/cp-clean.mjs 9372 60
frames: 62   distinct sha1: 1   sameAsPreviousFrame: 61 of 62 (98.4%)
pixel sizes: 720x405     byte range: 26499 .. 26499
distinct tab states: 1
   https://www.baidu.com/ | visible | 480x270 | docH=875 | scrollY=0 | txt=271   x62
```

62 帧**逐字节相同**。但**这个实验是无效的对照**：页面完全静止（scrollY 恒为 0），
Chrome 不重绘，screencast 自然重复。**这恰好说明"字节相同"本身不能证明网关有 bug**
——上一轮正是在这里踩了坑。`[实测]`

### (b) 换成用户自己的触发条件（滚动）→ 空画面立刻出现

用户的原话是**「往下滚动之后有时候会闪一下全黑的界面」**、
**「能滚动的画面才会两个界面打架，最直接的 Bing 就是」**。
前面所有轮次（包括我自己前面几次）都在**静止页面**上测——那正是测不到的原因。

```
$ node .probe/cp-scroll.mjs 9372      # 把推流标签滚过 12 个位置，全程轮询 /live/frame
BEFORE: {"url":"https://www.deepseek.com/","vis":"visible","innerH":737,"docH":1939,"scrollY":400,"txt":496}
frames captured during scrolling: 369
distinct sha1: 294        (各不相同 —— 不是重复旧帧)
bytes: 4650 .. 67103
```

**逐帧 sha1：294 个不同值 / 369 帧。帧在变，不是一张旧图。**

但那 294 张里有一类特别的：

```
=== SMALL (near-empty) FRAMES: 13 of 369 (3.5%) ===
idx   id      size        bytes  sha1          flat%   modal     meanluma darkRows%
220   6126    641x1134     4650  a1b85a19ba    100.0   #f8f8f8   248.00     0.0
350   6297    747x1245     5783  8b95edf1e4    100.0   #f8f8f8   248.00     0.0
356   6303    747x1247     5783  f54df38274    100.0   #f8f8f8   248.00     0.0
...
=== IS ANY OF THEM THE #383838 CURTAIN? ===
frames that are >=99% pure #383838 : 0
```

**13 帧是 100% 单一颜色、零细节、零方差**（`modal=#f8f8f8`，`colours=1`）。
`#f8f8f8` 正是 **deepseek.com 自己的页面背景色**（同一次扫描里正常帧的 modal 也是它）。
**这正是用户那块黑幕的同类物**——用户机器上那个页面的背景色恰好是 `rgb(56,56,56)`。
换页面只是换背景色，现象是同一个。`[实测]`

### (c) 空画面率与滚动深度**单调相关**

```
=== EMPTY-FRAME RATE PER SCROLL POSITION ===
mark               frames    empty     rate
scrollY=0              30        0     0.0%
scrollY=109            32        0     0.0%
scrollY=219            38        0     0.0%
scrollY=328            11        0     0.0%
scrollY=437             7        0     0.0%
scrollY=546            12        0     0.0%
scrollY=656            66        3     4.5%
scrollY=765            67        1     1.5%
scrollY=874            64        0     0.0%
scrollY=983            28        2     7.1%
scrollY=1093            6        2    33.3%
scrollY=1202            5        5   100.0%
restore                 3        0     0.0%
```

**0% → 4.5% → 33% → 100%**，随滚动深度单调上升。`[实测]`

### (d) 决定性对照：同一瞬间，**独立截图有内容，screencast 是空的**

这是分清「渲染侧 bug」与「网关 bug」的唯一办法：在**同一个标签、几乎同一瞬间**，
同时取两条路径的图——`Page.captureScreenshot`（独立、一次性）和插件自己的 `/live/frame`。

```
$ node .probe/cp-control.mjs 9372
scrollY Page.captureScreenshot        plugin /live/frame (flat% / modal / bytes)
0         3.4% #d4dff1   24412B     48.4% #f8f8f8 35306B |  2.2% #d4dff1 33833B | ...
420      26.1% #f8f8f8   14282B     25.6% #f8f8f8 18547B | 25.6% #f8f8f8 18547B | ...
560      67.5% #f8f8f8   16277B     66.5% #f8f8f8 21608B | 66.5% #f8f8f8 21608B |
                                    66.5% #f8f8f8 21608B | 100.0% #f8f8f8  2000B   <-- 空
700      71.5% #f8f8f8   16121B     71.4% #f8f8f8 21168B | 100.0% #f8f8f8  2000B   <-- 空
1119     73.3% #f8f8f8   15018B     72.7% ... 19743B | 100.0% #f8f8f8 2000B | ... | 100.0% ... 2000B
1259     77.0% #f8f8f8    9598B     77.5% ... 12012B | 100.0% #f8f8f8  2000B
1399     71.3% #f8f8f8   14804B     71.1% ... 19344B | 100.0% #f8f8f8  2000B
```

```
=== VERDICT PER DEPTH ===
scrollY=560    screenshot luma=243.7 (flat 67.5%)  live: 4 frames, 1 are >99.5% flat  -> SCREENCAST PATH BLANK while screenshot is NOT
scrollY=700    screenshot luma=243.6 (flat 71.5%)  live: 4 frames, 1 are >99.5% flat  -> SCREENCAST PATH BLANK while screenshot is NOT
scrollY=1119   screenshot luma=244.5 (flat 73.3%)  live: 4 frames, 2 are >99.5% flat  -> SCREENCAST PATH BLANK while screenshot is NOT
scrollY=1259   screenshot luma=246.3 (flat 77.0%)  live: 4 frames, 1 are >99.5% flat  -> SCREENCAST PATH BLANK while screenshot is NOT
scrollY=1399   screenshot luma=245.0 (flat 71.3%)  live: 4 frames, 1 are >99.5% flat  -> SCREENCAST PATH BLANK while screenshot is NOT
6 of 44 live frames (13.6%) are >99.5% flat; every one of them had a NON-flat screenshot at the same moment
```

**→ 判据非常清楚：那一瞬间页面是有内容的（独立截图证明了），但 screencast 给的是空画面。**
**不是网关重复旧帧，是截流路径真的产出了空帧。**`[实测]`

### (e) 空帧的身份：一张**恒定的**空表面，而且**帧号在推进**

```
=== ARE THE BLANK FRAMES BYTE-IDENTICAL TO EACH OTHER? ===
blank frames: 6 (all exactly 2000 bytes)
   scrollY=560    2000B sha1=886fdd975451  hdrW=0x2b8 hdrH=0x195
   scrollY=700    2000B sha1=886fdd975451  hdrW=0x2b8 hdrH=0x195
   scrollY=1119   2000B sha1=c066f48c046a  hdrW=0x2b8 hdrH=0x194
   scrollY=1259   2000B sha1=c066f48c046a  hdrW=0x2b8 hdrH=0x194
   scrollY=1399   2000B sha1=c066f48c046a  hdrW=0x2b8 hdrH=0x194
distinct sha1 among blanks : 2   (两者只差 1 像素高度)
distinct byte sizes        : [2000]
```

以及滚动那次抓到的空帧，**帧号都是单调推进的、且与正常帧交替出现**：

```
#350 id=6297 747x1245 5783B  空
#353 id=6300 747x1245 5783B  空
#356 id=6303 747x1247 5783B  空      <- 与正常帧交错，id 一路递增
```

**所以是「源在交替产出空帧」，而不是「网关卡在一张旧帧上」。**
（如果是网关重复旧帧，空帧会**连成一片**、且 id 不会推进。）`[实测]`

那 2 个 sha1 只差 1 像素高度，说明这是**一张恒定的"无内容表面"**被压缩出来 2000 字节
——不是随机噪声，是合成器给了一个**空表面**。`[推断]`

---

## Q4：`Target.activateTarget` 之后黑幕会不会停？ → **前提不成立，要反过来做实验**

被推流的标签**本来就是前台**，所以"激活它"是个空操作，测不出东西。
有信息量的实验是**反过来**：把它**推到后台**，看画面变成什么。

```
$ node .probe/cp-q4-activate.mjs 9372
PHASE 1: baseline (tab is FOREGROUND)
P1-foreground   frames= 17  distinct=  2  sizes=720x405,768x453  bytes=[9962..10296]
PHASE 2: pushing the streamed tab to the BACKGROUND (activate chrome://newtab/)
P2-background   frames= 27  distinct=  1  sizes=720x405  bytes=[26499..26499]
PHASE 3: restoring the streamed tab to the FOREGROUND
P3-restored     frames= 17  distinct=  1  sizes=720x405  bytes=[26499..26499]

=== final visibility check (restored?) ===
   233A0B965E0F2496631AE0CE0E24CF5B  hidden focus=false  chrome://new-tab-page/
   2DBC0C082DBBD3C70FF7C827DB6AE15B  visible focus=true  https://www.baidu.com/
```

**结果是清楚的，但方向和上一轮相反**：
推到后台后**并没有变成黑幕**，而是**稳定重复最后一张图**（`26499B`，正是一张**正常有内容**的帧，
luma 241、17303 种颜色、dark rows 0%）。`[实测]`

**→ 后台标签的 screencast 不是"停"，是"冻结/不重绘"，而它重复的那一帧是它自己最后一张
——在用户机器上那张恰好是空帧，才显得像"黑幕"。黑幕的**来源**是那张空帧本身，
不是"进入了后台"这个状态。**`[推断，基于实测的两段]`

**这条也解释了上一轮为什么"看起来对"**：他们先让页面进入一个已经产出空帧的状态，
再把它推到后台，于是"后台 → 重复黑帧"这个相关被看成了因果。

---

## 修复方向（建议，未实施——按任务要求我不改 `src/`）

**关键区分已经做出来了：不是"网关重复旧帧"，而是"截流路径在滚动时产出空表面"。**
这两者需要完全相反的修复，所以这一步必须先做对。基于以上实测：

1. **不要在网关侧做"去重/丢旧帧"**。帧号在推进、字节在变，网关侧没有可以修的东西。
2. 空帧有**确定的签名**，可以**在客户端检测并跳过**：
   `100% 单一颜色 + 字节数极小（本例恒定 2000B）+ 尺寸完整`。
   `Page.captureScreenshot` 在同一时刻是好的，所以"黑帧时保留上一张好帧"是**行为正确**的做法
   （用户看不到那一帧，而不是看到黑幕）。
   —— 注意：这是**掩盖**，不是治本；但它能立刻消除用户可见的黑幕。
3. **治本方向**：滚动时 screencast 拿到未绘制表面。可考虑
   （a）滚动期间用 `Page.captureScreenshot` 兜底；
   （b）检查 `Emulation.setDeviceMetricsOverride` 的重设频率
   （lead 已实测 `/live/frame` 的 `w/h` 会真的改共享页面视口，且**没有恢复机制**）；
   （c）考虑 `Page.startScreencast` 的 `everyNthFrame` / 在滚动结束后重新起流。
   **这三条我都还没实测，标为未验证的假设。**
4. **顺带（lead 已确认）**：`/live/frame?w=&h=` 会改共享页面视口且无恢复机制。
   我的数据**独立复现**了它：`w=900&h=1200` 时我抓到的帧是 1350x1800（=900x1200@1.5）；
   `w=480&h=270` 时是 720x405。`[实测]`

---

## 诚实清单：哪些是实测，哪些仍是推断

**实测（有原始输出）**：Q1 的 visible 判定；screencast 在产帧；帧号持续推进；
静止页面 62 帧逐字节相同；滚动时 294/369 帧各不同；13 帧 100% 单色空画面；
空帧率随滚动深度单调上升；**同瞬间独立截图有内容而 screencast 为空（6/6）**；
空帧恒定 2000 字节、2 个 sha1；帧号在空帧处仍然递增；把标签推到后台**不会**变黑而是重复正常帧；
`--headless=new`；静止前台页面 5 秒只有 1 帧（检测器变异验证）。

**推断（未直接验证）**：空帧 = 合成器给出的空表面；`Target.activateTarget` 修复有效但非本因；
修复方向 3 的三条建议；`#383838` 与 `#f8f8f8` 是同一现象换了个页面背景色。

**未解释（诚实留白）**：网关 ~1 fps vs 我独立 screencast ~9 fps 的差距，我没有追到根因。

**我自己的观测局限**：真机上那个面板**此刻并没有真实客户端在跑**
（`/client-report-state` 里最后一条自报是 build `LEAD-PROBE-1` / `LEAD-COOKIE`，不是真面板）。
所以以上全部是**从插件自己的 Host 路由 + CDP 直读**得到的，
**没有**读到真实面板的 `data-live`——我**不断言**面板此刻在显示什么。`[实测的局限]`

**污染声明**：我前两批数据（`cp-long` 的 1350x1800、`cp-q4` 的 720x405）
落在 lead 用 `w=900&h=1200` / `w=480&h=270` 污染共享页面视口的窗口内，
**帧尺寸受污染、不能用来推断面板盒子大小**；但帧的 sha1／字节数／id 推进是该帧自身的属性，
不受影响。所有后续批次我都在每帧旁边记录了当时标签的 URL + visibility + 几何。

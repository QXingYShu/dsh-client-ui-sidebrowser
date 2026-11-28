# 交付说明：搜索栏右半边不显示（内容宽度测量修复）

日期：2026-10-18
缺陷报告：「有一个页面显示bug，就是这个搜索栏右半边显示不出来，修一下」，后续澄清「字体大小正常，就是右边没了」。

## 症状

cn.bing.com 在侧边浏览器里，搜索框和它的建议下拉列表**右半边被切掉**：放大镜、麦克风图标、每条建议的尾部都看不到。左侧、上下、卡片背景都正常，字号也正常。

## 根因

两层，缺一不可：

**第一层（必应的行为）**：搜索框一旦获得焦点，必应把它自己的宽度固定成 `975px`（`max-width: 975px` 是站点自己设的）。侧栏只给了约 481px 的布局宽度，于是 975 > 481，右边必然超出可视区。这是桌面站在窄视口下的固有缺陷，不是我们的截图或缩放问题——在真实的 481px Chrome 窗口里也一样会切。

**第二层（我们的缺陷，也是真正该修的）**：面板本来有「页面需要更宽就自动加宽布局，再把整页缩放进侧栏」的机制，但它的输入是错的。

驱动层用这段表达式测量页面需要多宽：

```js
contentWidth: Math.max(root.scrollWidth, root.clientWidth)
```

在必应上它报 **768**，而页面真实需要 **1015**。原因是搜索框挂在一个 `position: fixed` 祖先下面（实测祖先链：`FORM#sb_form`(relative) → `DIV`(**fixed**) → `DIV`(relative) → …），而 **fixed 容器的溢出不计入文档的 scrollWidth**。于是页面看起来「装得下」，加宽机制永远不触发，右半边就没了。

同页面同刻实测对比：

```
documentElement.scrollWidth = 768      <- 偏小
body.scrollWidth           = 768
元素最右墨迹                = 1015      <- 真实需求
```

## 修复

只改一处：`src/browser/driver.ts` 的 `PAGE_VIEWPORT_EXPRESSION`。

测量不再只信 `scrollWidth`，而是遍历绘制盒取最右边缘，并且**尊重祖先裁剪**：

- 被祖先 `overflow: hidden/clip/auto/scroll` 裁掉的墨迹**不算**需要——否则一个 `overflow:hidden` 的轮播（5000px 幻灯片塞在 400px 窗口里）会把面板一路顶到上限。
- **例外**：`position: fixed` 盒子的包含块是视口，能逃逸祖先裁剪，它的墨迹是真在屏幕上的——这正是必应那条，也正是这段遍历存在的理由。
- 遍历以 `VIEWPORT_INK_NODE_BUDGET = 4000` 封顶。实测必应 524 节点全量遍历只需 **2ms**，但长文章可能有数万节点，而这段代码**每帧测量都会跑**，所以不给页面拖慢镜像的机会。

## 验证

### 端到端（真机，出货表达式）

在真 Chrome 里跑客户端真实的 `nextLayoutWidth` 判定（含 24px slack、3 次确认、1280 上限）：

```
r0  layout=481   reported=1015  fits=false
r3  layout=1008  reported=1008  fits=false
r6  layout=1071  reported=1071  fits=false
r7  layout=1071  reported=1076  formRight=1053 fits=true
r8-r11 稳定 layout=1071 fits=true
```

收敛到 **1071px 布局**，搜索框右边缘 1053 落在 1071 之内 —— 右半边完整可见。**客户端一行没改**。

### 裁剪矩阵（真 Chrome）

```
carousel (overflow:hidden 里 5000px) -> 500   truth 500   OK
scrollbox (overflow:auto  里 5000px) -> 500   truth 500   OK
plain                                -> 496   truth 496   OK
```

### 单元测试

新增 `tests/viewport-ink.test.ts`，9 条，全部通过；其中：

- `sees past a position:fixed ancestor that scrollWidth cannot account for` —— 必应回归测试
- `does not widen the page for a slide a hidden overflow cuts off` —— 轮播回归测试
- `treats a scrollable container as clipping, not as ink`
- `still measures a fixed box underneath the ancestor that clips it` —— 两条规则的接缝
- 另含节点预算、零宽盒、无 body、clientWidth 下界等契约

### 全量

```
npx tsc --noEmit   -> 无输出（干净）
npx vitest run     -> Test Files 38 passed (38) / Tests 869 passed (869)
npx tsdown         -> Build complete, lib/index.js 713.23 kB
```

三处安装路径构建产物一致（md5 `597be43d20d4`，713229 B）：

- `E:/agent project/dsh-sidebrowser/lib/index.js`
- `~/.dsh/profiles/desktop/node_modules/dsh-sidebrowser/lib/index.js`（junction → 仓库）
- `~/.dsh/profiles/desktop/node_modules/@dsh-external/dsh-client-ui-sidebrowser/lib/index.js`（纯目录，Host 实际加载）

## 用户需要做的

1. **重启 DeepSeek Harness**（Host 侧是驱动层，必须重启才拿到新测量）。
2. **刷新浏览器页面**（客户端资源）。
3. 打开 cn.bing.com，点搜索框输入几个字确认右半边（麦克风、放大镜、建议列表尾部）都在。

## 已知取舍（已与用户确认）

页面会按约 1071px 排版再缩放进 481px 侧栏，**整页文字会缩到约 45%**，明显变小。这是让右半边可见的代价。用户已在两个方案中明确选择这一条（而不是「保持 1:1 字号、接受右边被切」或「最多加宽 1.5 倍」）。

## 未做的事

- 没有改 `src/client/**`：加宽判定本身正确，测试 9 条全过，收敛也已在真机证实。
- 没有改 `src/host/**`：两条传输（socket 与长轮询）都已验证稳定下发几何。
- 没有引入移动端 UA 模拟。它在 512px 下确实不裁切，但会改变站点返回的页面，是另一种产品行为，不是修 bug。

## 这次修复暴露出的一个既有缺陷（已记录，未修）

加宽的「已索取宽度」是**只增不减的棘轮**（`nextLayoutWidth` 里 `const nextRequired = Math.max(required, candidate)`），而 `LiveSurface` 在 `src/client/panel.tsx:1331` 挂载时**没有 `key`**，切换 tab 不会重挂载。

结果：在必应把它顶到 1015 之后，切到一个本来就装得下的页面，面板仍会按 1015 排版 —— 那个页面被放大 2.1 倍。

这是既有设计（防闪烁），不是本次修复引入的；但本次修复让它变得容易被撞上，因为以前必应只报到 768、棘轮停在 768，视觉上不明显。

已用 `tests/cross-tab-width.test.ts` 把当前行为钉住（2 条测试），文件顶部注明「这记录的是缺陷现状，将来修好后应反转断言而不是删除测试」。

修法方向（未实施）：让棘轮在 Host 报告换页时归零。socket 传输已有 `meta.id`（`use-live-frame.ts:1670` 用它判断换页），但 `LivePageMeta` 不把它暴露给 `LiveSurface`；长轮询传输目前**完全没有** tab 身份（`frameHeaders()` 不发送 `x-dsh-tab-id`）。所以修它需要先给两条传输补上 tab 身份，属于独立的一块工作。

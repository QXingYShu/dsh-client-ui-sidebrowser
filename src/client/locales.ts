/**
 * Copy for the side-browser panel and the selection mini-popup.
 *
 * Two dictionaries (zh-first, English fallback) selected by the document
 * language, with a runtime override wired by the client `apply()` so the
 * surfaces follow a language change without a page reload — the same two-step
 * shape the task-board client uses, for the same reason: a plugin half must
 * never depend on the locale service having applied before its first render,
 * so the document-language pick stays as the unwired fallback.
 *
 * Key naming follows `area.thing` (`panel.*` for the tab body, `popup.*` for
 * the selection box, `settings.*` for the plugin settings card). A key that
 * reads as a template carries `{name}` placeholders filled by `t(key, params)`.
 *
 * @module
 */

/** zh dictionary; the key set is the compile-time source of truth. */
export const zh = {
  // --- Panel ---------------------------------------------------------------
  'panel.title': '侧边浏览器',
  'panel.hintShort': '实时画面 · 无需另开窗口',
  'panel.nav.back': '后退',
  'panel.nav.forward': '前进',
  'panel.nav.reload': '刷新',
  'panel.nav.stop': '停止',
  'panel.window.show': '打开真实 Chrome 窗口（手动登录或完成安全验证）',
  'panel.window.hide': '收起真实 Chrome 窗口，返回无窗口模式',
  'panel.window.restartHint': '切换窗口会重启 Chrome；标签页会恢复，但未提交的文字可能丢失。',
  'panel.url.placeholder': '输入网址或搜索内容，回车打开',
  'panel.url.home': '主页',
  // The real window is available for manual sign-in and website security checks.
  'panel.windowOnDesktop': '页面在主机桌面的浏览器窗口中，这里是它的实时画面',
  'panel.windowOnDesktopShort': '实时画面 · 主机桌面上的浏览器窗口',
  'panel.connection.connecting': '正在连接主机浏览器…',
  'panel.connection.ready': '已连接',
  'panel.connection.lost': '与主机浏览器的连接断开，正在重试…',
  'panel.connection.restarting': '正在重启主机浏览器以匹配你的屏幕缩放（通常约 3 秒，网络或磁盘慢时会久一些；页面会重新载入，输入框里没提交的内容会丢失）…',
  'panel.connection.unavailable': '主机上没有可用的浏览器窗口',
  'panel.text.toggle': '页面文本',
  'panel.text.show': '显示页面文本',
  'panel.text.hide': '隐藏页面文本',
  'panel.text.loading': '正在读取页面文本…',
  'panel.text.empty': '这个页面没有可提取的文字（可能是画布或纯图片页面）',
  'panel.text.failed': '读取页面文本失败：{error}',
  'panel.text.refresh': '重新读取页面文本',
  // Both spellings of the same point: this control inserts a long block of text,
  // and ordinary typing belongs in the page itself, where the input method draws
  // its candidate window at the caret. Calling it "the typing strip" told the user
  // it was how you type, which is the belief that produced a strip on every
  // sentence.
  'panel.composer.open': '打开输入条（手动插入长文本；打字请直接在页面里输入）',
  'panel.composer.close': '收起输入条',
  'panel.composer.placeholder': '在这里打字，然后插入到页面里（Enter 发送，Shift+Enter 换行）',
  'panel.composer.insert': '插入',
  'panel.composer.send': '发送',
  // The first sentence is the caveat that has always applied to THIS control, kept
  // word for word: the strip is a textarea in the sidebar whose caret is not the
  // page's caret, so while you compose in it the candidate window is drawn over the
  // strip. The second sentence is what changed. Typing straight into the page has no
  // such caveat any more — the composition happens in the surface's invisible
  // editing host, pinned to the click — and leaving the note as a blanket warning
  // about "typing" would have the panel explaining away a problem it has fixed.
  'panel.composer.note': '候选框由操作系统画在这个面板上，而光标在远端页面里，所以选候选时看不到字会落在哪。这是镜像方式固有的，不是故障。直接在页面里打字没有这个问题：候选框会跟着你点的位置走。',
  // The strip covers the page it types into, and which part of the page it covers
  // depends on what the user is doing — so it is dragged by this bar. The hint says
  // what the bar does, because a bar with no text and no visible affordance reads as
  // decoration rather than as a handle.
  'panel.composer.dragHint': '拖动这里可以移动输入条，让它别挡住你要输入的地方',
  'panel.composer.reset': '把输入条放回原来的位置',
  'panel.composer.resetShort': '复位',
  'panel.composer.inserted': '已经插入到页面里了',
  'panel.composer.notFound': '已经发出去了，但页面里没有出现这段文字：页面可能没有可以输入的地方，或者那个输入框是受控的、把内容弹了回去。',
  'panel.composer.notSent': '没有发出去：这个 Host 还不支持把文字插进页面。',
  // The third outcome: the write was accepted, the page could not be read back.
  // Reported as neither success nor failure, because it is neither.
  'panel.composer.unknown': '已经交给页面了，但没能读回页面内容来确认。这段文字可能已经进去了，也可能被页面吞掉了。',
  'panel.tabs.title': '浏览器标签页',
  'panel.tabs.close': '关闭 {title}',
  'panel.tabs.new': '新标签页',
  'panel.tabs.empty': '没有浏览器标签页',
  'panel.tabs.active': '当前标签页：{title}',
  // Shown on a chip whose tab other sessions may drive. Deliberately one short
  // word: it sits inside a 132px chip next to the tab's own name.
  'panel.tabs.shared': '共享',
  'panel.tabs.owned': '由会话 {owner} 打开',
  'panel.autoReveal.short': '自动弹出',
  'panel.autoReveal.label': '自动弹出侧边浏览器',
  'panel.autoReveal.hint': '当你点“翻译”或“AI解释”，或者模型调用浏览器工具操作网页时，自动展开右侧栏。关掉之后，右侧栏只在你手动点按钮时才出现。',
  'panel.autoReveal.saved': '已保存',
  'panel.autoReveal.savedRemote': '已保存（对这个 DSH 配置生效，换机器也带着）',
  'panel.autoReveal.savedLocal': '已保存（只在这台机器的这个浏览器里生效）',
  'panel.autoReveal.failed': '没保存上：{reason}。这次改动没有生效，开关已经回到原来的状态。',
  'panel.autoReveal.reason.noForm': '这台 DSH 没有提供配置表单',
  'panel.autoReveal.reason.unavailable': '浏览器不允许保存本地设置',
  'panel.autoReveal.reason.refused': '部署拒绝了这次写入（配置可能由管理员管理）',
  'panel.autoReveal.reason.failed': '写入之后读不回来',
  'panel.diagnostics.show': '显示诊断信息',
  'panel.diagnostics.hide': '隐藏诊断信息',
  'panel.live.summary.idle': '实时画面：{transport}，还没有收到画面',
  'panel.live.summary.count': '实时画面：{transport}，已收到 {count} 帧',
  'panel.screenshot.alt': '主机浏览器当前页面的截图',
  'panel.screenshot.stale': '截图停在 {time}',
  'panel.error.title': '操作失败',
  'panel.pageTitle': '主机窗口：{title}',

  // --- Selection mini-popup ------------------------------------------------
  'popup.explain': 'AI 解释',
  'popup.translate': '翻译',
  'popup.copy': '复制',
  'popup.copied': '已复制',
  'popup.working': '处理中…',
  'popup.retry': '重试',
  'popup.close': '关闭',
  'popup.expand': '展开结果',
  'popup.collapse': '收起结果',
  'popup.result.label': '结果',
  'popup.fallback': '改用 DeepSeek 网页版',
  'popup.translate.withDeepSeek': '用 DeepSeek 网页版翻译',
  'popup.error.noSelection': '选中的文字已经消失了，请重新选择',
  'popup.error.host': '主机浏览器没有响应：{error}',
  'popup.answer.empty': '没有读到回答，请在主机窗口中查看',
  'popup.wordHint': '选中了一个词',
  'popup.sentenceHint': '选中了一段文字',

  // --- DeepSeek web bridge -------------------------------------------------
  'dsweb.opening': '正在打开 DeepSeek 网页版…',
  'dsweb.loginRequired': '请先在主机窗口中登录 DeepSeek，完成后重试',
  'dsweb.composerMissing': '没有找到 DeepSeek 的输入框，网页结构可能已经变化',
  'dsweb.composerMissingReason': '没有找到 DeepSeek 的输入框：{reason}',
  'dsweb.submitted': '已提交，等待 DeepSeek 回答…',
  'dsweb.timeout': '{seconds} 秒内没有等到回答结束',
  'dsweb.answer': 'DeepSeek 的回答',
  'dsweb.unavailable': '未能自动提交，请在主机窗口中完成登录或发送',

  // --- Translation ---------------------------------------------------------
  'translate.opening': '正在打开 {engine} 翻译…',
  'translate.siteResult': '{engine} 的译文已经显示在侧边浏览器里',
  'translate.siteMoved': '{engine} 的译文已经打开,但标签页被切到了别的页面',
  'translate.siteUnreachable': '打不开 {engine}，已改用 DeepSeek 网页版',
  'translate.siteBlank': '{engine} 没有显示任何内容，已改用 DeepSeek 网页版',
  'translate.fallbackFailed': 'DeepSeek 也没能给出结果：{reason}',
  'translate.fallbackUsed': '{engine} 没有返回可提取的译文，已改用 DeepSeek 网页版',
  'translate.failed': '翻译失败：{error}',
  'translate.target': '目标语言',
  'translate.engine': '翻译引擎',
  'translate.empty': '没有选中的内容',

  // --- Settings card -------------------------------------------------------
  'settings.title': '侧边浏览器',
  'settings.description': '把 DeepSeek 网页版、搜索引擎和翻译站放进 DSH 的右侧栏，并让你选中的文字可以直接解释或翻译。',
  'settings.notExposed': '当前 DSH 没有把本插件的设置项暴露给配置页面。请直接编辑 ~/.dsh/settings.yaml，或把下面的配置命名空间加入宿主设置白名单后重启。',
  'settings.readOnly': '当前部署以只读方式保存设置。',
  'settings.expand': '展开设置',
  'settings.collapse': '收起设置',
  'settings.save': '保存',
  'settings.saving': '保存中…',
  'settings.discard': '放弃修改',
  'settings.unsaved': '未保存',
  'settings.saveFailed': '部署没有接受这些值，内容保留在表单里等你修改。',
  'settings.invalidNumber': '请输入数字，留空表示使用默认值。',
  'settings.inherit': '继承默认',
  'settings.on': '开',
  'settings.off': '关',
  'settings.overridden': '已覆盖',
  'settings.reset': '恢复默认',
  'settings.defaultUrl': '默认打开的网址',
  'settings.defaultUrlHint': '打开侧边浏览器标签页时首先访问的地址。',
  'settings.pollInterval': '截图刷新间隔（秒）',
  'settings.pollIntervalHint': '每 1 到 10 秒抓取一次主机窗口的截图。间隔越短越费 CPU；默认 2 秒。',
  'settings.targetLanguage': '翻译目标语言',
  'settings.targetLanguageHint': '选中文本后点“翻译”时使用的目标语言。',
  'settings.translationEngine': '翻译引擎',
  'settings.translationEngineHint': '翻译站点速度更快；DeepSeek 网页版解释更自然，但会占用对话历史。',
  'settings.translationEngineAuto': '自动（单个词走有道，整句走 Bing）',
  'settings.enablePopup': '启用选中文本小工具',
  'settings.enablePopupHint': '在对话里选中文字后，在旁边显示“AI 解释 / 翻译 / 复制”小框。',
  'settings.enableAgentTools': '让 agent 使用浏览器工具',
  'settings.enableAgentToolsHint': '把 browser_* 工具交给会话中的模型，让它能读取并操作这个浏览器窗口。',
  'settings.autoReveal': '自动弹出侧边浏览器',
  'settings.autoRevealHint': '当你点“翻译”或“AI解释”，以及模型调用 browser_* 工具操作网页时，自动把右侧栏展开。这个开关在左下角按钮旁边也有，两处是同一个设置。',
  'settings.shortcuts': '快捷入口网址',
  'settings.shortcutsHint': '每行一条“名称 网址”。左侧栏浏览器里的快捷入口按钮由这里生成。',
  'settings.shortcutsInvalid': '第 {line} 行不是一个合法的网址',
  'settings.shortcutsSaved': '快捷入口已保存',
  'settings.agentTabCap': '每个会话最多打开几个标签页',
  'settings.agentTabCapHint': '模型一次最多能同时开着几个浏览器标签页，填 0 表示不限制；默认 8。超过上限时会先关掉它自己最早打开的那个。',
  'settings.agentUploadRoots': '允许上传文件的目录',
  'settings.agentUploadRootsHint': '模型只能从这些目录里取文件上传。多个目录用分号或逗号隔开，留空表示不允许上传。',
  'settings.agentTabSharing': '新开的标签页默认对别的会话可见',
  'settings.agentTabSharingHint': '关掉（默认）时，模型开的标签页只有它自己读得到；需要协作时它可以给某个标签页单独开共享。',

  // 独立于上面的 `panel.*`：那是 CDP 投屏标签页的文案，这是另一个 tab 的。
}

/** en dictionary; keyed identically to {@link zh}. */
export const en: Record<keyof typeof zh, string> = {
  'panel.title': 'Side browser',
  'panel.hintShort': 'Live view · no separate window',
  'panel.nav.back': 'Back',
  'panel.nav.forward': 'Forward',
  'panel.nav.reload': 'Reload',
  'panel.nav.stop': 'Stop',
  'panel.window.show': 'Show the real Chrome window (for manual sign-in or security checks)',
  'panel.window.hide': 'Hide the real Chrome window and return to headless mode',
  'panel.window.restartHint': 'Switching window modes restarts Chrome; tabs are restored, but unsubmitted text can be lost.',
  'panel.url.placeholder': 'Type a URL or a search, press Enter',
  'panel.url.home': 'Home',
  'panel.windowOnDesktop': 'The page is a real Chrome window on your desktop; this is its live view.',
  'panel.windowOnDesktopShort': 'Live view · a browser window on your desktop',
  'panel.connection.connecting': 'Connecting to the host browser…',
  'panel.connection.ready': 'Connected',
  'panel.connection.lost': 'Lost the host browser connection, retrying…',
  'panel.connection.restarting': 'Restarting the host browser to match your screen scale (usually about 3 s, longer on a slow disk or network; the page reloads and anything you had typed but not sent is lost)…',
  'panel.connection.unavailable': 'No browser window is available on the host',
  'panel.text.toggle': 'Page text',
  'panel.text.show': 'Show the page text',
  'panel.text.hide': 'Hide the page text',
  'panel.text.loading': 'Reading the page text…',
  'panel.text.empty': 'This page has no extractable text (canvas- or image-only)',
  'panel.text.failed': 'Reading the page text failed: {error}',
  'panel.text.refresh': 'Re-read the page text',
  'panel.composer.open': 'Open the typing strip (insert long text by hand; to type, click the page itself)',
  'panel.composer.close': 'Close the typing strip',
  'panel.composer.placeholder': 'Type here, then send it to the page (Enter to send, Shift+Enter for a new line)',
  'panel.composer.insert': 'Insert',
  'panel.composer.send': 'Send',
  // The same caveat as the Chinese, word for word where it still applies: the strip's
  // caret is not the page's, so a candidate chosen here is drawn over the strip
  // rather than over the page. The final sentence is the part that changed — typing
  // into the page itself has no such caveat, and saying otherwise would be the panel
  // explaining away a problem it has fixed.
  'panel.composer.note': 'The candidate window is drawn by the operating system in this panel, while the caret is in the remote page, so you cannot see where the text will land while you are choosing. That is inherent to mirroring a page, not a fault. Typing straight into the page does not have that problem: the candidate window follows the point you clicked.',
  // The strip covers the page it types into, and which part it covers depends on
  // what the user is doing, so this bar drags it out of the way.
  'panel.composer.dragHint': 'Drag here to move the strip so it stops covering the box you are typing into',
  'panel.composer.reset': 'Put the strip back where it started',
  'panel.composer.resetShort': 'Reset',
  'panel.composer.inserted': 'It is in the page now',
  'panel.composer.notFound': 'It was sent, but the page does not show this text: the page may have nowhere to type, or that box is a controlled one that put the value back.',
  'panel.composer.notSent': 'Not sent: this host cannot put text into the page yet.',
  // The third outcome: the write was accepted, the page could not be read back.
  'panel.composer.unknown': 'Handed to the page, but it could not be read back to confirm. It may have landed, or the page may have swallowed it.',
  'panel.tabs.title': 'Browser tabs',
  'panel.tabs.close': 'Close {title}',
  'panel.tabs.new': 'New tab',
  'panel.tabs.empty': 'No browser tabs',
  'panel.tabs.active': 'Current browser tab: {title}',
  'panel.tabs.shared': 'shared',
  'panel.tabs.owned': 'opened by {owner}',
  'panel.autoReveal.short': 'Auto-open',
  'panel.autoReveal.label': 'Open the side browser automatically',
  'panel.autoReveal.hint': 'Expand the right sidebar when you press Translate or AI explain, and when the model drives the page with its browser tools. With this off the sidebar appears only when you open it yourself.',
  'panel.autoReveal.saved': 'Saved',
  'panel.autoReveal.savedRemote': 'Saved (it applies to this DSH profile, on other machines too)',
  'panel.autoReveal.savedLocal': 'Saved (this browser on this machine only)',
  'panel.autoReveal.failed': 'Not saved: {reason}. The change did not take effect, and the switch is back where it was.',
  'panel.autoReveal.reason.noForm': 'this DSH serves no settings form',
  'panel.autoReveal.reason.unavailable': 'the browser will not store local settings',
  'panel.autoReveal.reason.refused': 'the deployment refused the write (configuration may be managed for you)',
  'panel.autoReveal.reason.failed': 'the value could not be read back after writing',
  'panel.diagnostics.show': 'Show diagnostics',
  'panel.diagnostics.hide': 'Hide diagnostics',
  'panel.live.summary.idle': 'Live view: {transport}, no frame yet',
  'panel.live.summary.count': 'Live view: {transport}, {count} frames received',
  'panel.screenshot.alt': 'Screenshot of the host browser’s current page',
  'panel.screenshot.stale': 'Screenshot frozen at {time}',
  'panel.error.title': 'Action failed',
  'panel.pageTitle': 'Host window: {title}',

  'popup.explain': 'AI explain',
  'popup.translate': 'Translate',
  'popup.copy': 'Copy',
  'popup.copied': 'Copied',
  'popup.working': 'Working…',
  'popup.retry': 'Retry',
  'popup.close': 'Close',
  'popup.expand': 'Expand result',
  'popup.collapse': 'Collapse result',
  'popup.result.label': 'Result',
  'popup.fallback': 'Retry with the DeepSeek web page',
  'popup.translate.withDeepSeek': 'Translate with the DeepSeek web page',
  'popup.error.noSelection': 'The selected text is gone; select it again',
  'popup.error.host': 'The host browser did not answer: {error}',
  'popup.answer.empty': 'No answer could be read; look at the host window',
  'popup.wordHint': 'One word selected',
  'popup.sentenceHint': 'A passage selected',

  'dsweb.opening': 'Opening the DeepSeek web page…',
  'dsweb.loginRequired': 'Log in to DeepSeek in the host window first, then retry',
  'dsweb.composerMissing': 'The DeepSeek composer was not found; the page structure may have changed',
  'dsweb.composerMissingReason': 'The DeepSeek composer was not found: {reason}',
  'dsweb.submitted': 'Submitted, waiting for DeepSeek to answer…',
  'dsweb.timeout': 'No completed answer within {seconds} seconds',
  'dsweb.answer': 'DeepSeek’s answer',
  'dsweb.unavailable': 'Could not submit automatically — please finish logging in or sending in the host window',

  'translate.opening': 'Opening {engine} translation…',
  'translate.siteResult': 'The {engine} result is open in the side browser',
  'translate.siteMoved': '{engine} was opened, but the tab was switched to another page',
  'translate.siteUnreachable': 'Could not open {engine}; falling back to the DeepSeek web page',
  'translate.siteBlank': '{engine} showed nothing readable; falling back to the DeepSeek web page',
  'translate.fallbackFailed': 'DeepSeek could not provide a result either: {reason}',
  'translate.fallbackUsed': '{engine} had no extractable translation; falling back to the DeepSeek web page',
  'translate.failed': 'Translation failed: {error}',
  'translate.target': 'Target language',
  'translate.engine': 'Translation engine',
  'translate.empty': 'Nothing is selected',

  'settings.title': 'Side browser',
  'settings.description': 'Put the DeepSeek web app, a search engine and translation sites into the DSH right sidebar, and act on selected text with one click.',
  'settings.notExposed': 'This DSH build does not expose this plugin’s settings namespace to the configuration page. Edit ~/.dsh/settings.yaml directly, or allow the namespace in the Host settings allowlist and restart.',
  'settings.readOnly': 'This deployment stores settings read-only.',
  'settings.expand': 'Show settings',
  'settings.collapse': 'Hide settings',
  'settings.save': 'Save',
  'settings.saving': 'Saving…',
  'settings.discard': 'Discard',
  'settings.unsaved': 'Unsaved',
  'settings.saveFailed': 'The deployment did not accept these values; they are left for you to correct.',
  'settings.invalidNumber': 'Enter a number, or leave blank to use the default.',
  'settings.inherit': 'Inherit',
  'settings.on': 'On',
  'settings.off': 'Off',
  'settings.overridden': 'Overridden',
  'settings.reset': 'Reset',
  'settings.defaultUrl': 'URL opened by default',
  'settings.defaultUrlHint': 'The address the side-browser tab visits when it opens.',
  'settings.pollInterval': 'Screenshot interval (seconds)',
  'settings.pollIntervalHint': 'How often the host window is captured, from 1 to 10 seconds. Shorter is smoother but busier; the default is 2.',
  'settings.targetLanguage': 'Translation target language',
  'settings.targetLanguageHint': 'The target language used when you press Translate on selected text.',
  'settings.translationEngine': 'Translation engine',
  'settings.translationEngineHint': 'A translation site is faster; the DeepSeek web page explains better but fills your chat history.',
  'settings.translationEngineAuto': 'Automatic (a single word goes to Youdao, a whole sentence to Bing)',
  'settings.enablePopup': 'Selection mini-popup',
  'settings.enablePopupHint': 'Show an “AI explain / Translate / Copy” box beside text you select in a conversation.',
  'settings.enableAgentTools': 'Browser tools for the agent',
  'settings.enableAgentToolsHint': 'Give the session’s model the browser_* tools so it can read and operate this browser window.',
  'settings.autoReveal': 'Open the side browser automatically',
  'settings.autoRevealHint': 'Expand the right sidebar when you press Translate or AI explain, and when the model drives the page with its browser_* tools. The same switch sits beside the sidebar button at the bottom left; both are one setting.',
  'settings.shortcuts': 'Shortcut URLs',
  'settings.shortcutsHint': 'One “name URL” pair per line. These become the shortcut buttons in the sidebar browser.',
  'settings.shortcutsInvalid': 'Line {line} is not a usable URL',
  'settings.shortcutsSaved': 'Shortcuts saved',
  'settings.agentTabCap': 'Tabs a session may open at once',
  'settings.agentTabCapHint': 'How many browser tabs the model may keep open at the same time; 0 means no limit. The default is 8, and past the cap its oldest tab is closed first.',
  'settings.agentUploadRoots': 'Directories uploads may come from',
  'settings.agentUploadRootsHint': 'The model may only upload files from these directories. Separate several with semicolons or commas; leave blank to allow no uploads.',
  'settings.agentTabSharing': 'Tabs an agent opens are visible to other conversations',
  'settings.agentTabSharingHint': 'Off by default: a tab the model opens is readable only by the conversation that opened it. It can still share one tab at a time.',

  // Separate from `panel.*` above: those are the CDP tab's copy, this is another
  // tab's. The unsupported copy is what a web-profile user sees instead of a
  // blank pane, so it has to say what still works.
}

/** The dictionary key union. */
export type SideBrowserKey = keyof typeof zh

/**
 * The active dictionary, picked from the document language.
 *
 * This is the fallback path only: once {@link setRuntimeTranslate} has wired
 * the locale service, `t` never reads it.
 * @returns the dictionary for the document language.
 */
export function dictionary(): Record<SideBrowserKey, string> {
  const lang = typeof document !== 'undefined' ? document.documentElement.lang : 'zh'
  return lang.toLowerCase().startsWith('en') ? en : zh
}

/**
 * The SDK translate seat, wired by `apply()` once `ctx.locale` is bound.
 *
 * Reading the active locale at call time (rather than closing over one
 * dictionary) is what lets a language switch reach an already-mounted panel
 * without reloading the page.
 */
let runtimeT: ((key: SideBrowserKey, params?: Record<string, string>) => string) | undefined

/**
 * Wire (or, with `undefined`, unwire) the SDK translate seat.
 * @param translate - the namespace-bound translate, or undefined to restore the document-language pick.
 */
export function setRuntimeTranslate(translate: ((key: SideBrowserKey, params?: Record<string, string>) => string) | undefined): void {
  runtimeT = translate
}

/**
 * Translate one key.
 *
 * The locale service substitutes `{name}` placeholders itself; the fallback
 * path does the same here so both behave identically for the panel.
 * @param key - dictionary key.
 * @param params - placeholder values.
 * @returns the translated string.
 */
export function t(key: SideBrowserKey, params?: Record<string, string>): string {
  if (runtimeT !== undefined) return runtimeT(key, params)
  let text: string = dictionary()[key]
  if (params !== undefined) {
    for (const [name, value] of Object.entries(params)) {
      text = text.replaceAll(`{${name}}`, value)
    }
  }
  return text
}

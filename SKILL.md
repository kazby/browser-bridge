---
name: browser-bridge
description: 让 AI / 命令行直接操作用户正在使用的浏览器 —— 读取页面内容、点击、输入、跳转、执行 JS。用「本地常驻服务 + 油猴脚本」实现：不需要开调试端口、不需要重启浏览器、不需要导出任何登录凭证。当用户说"你能控制我的浏览器吗"、"帮我点页面上的那个按钮"、"读一下我现在这个页面"、"自动化操作这个网站（但已在登录态）"，或需要绕过 Playwright/无头浏览器无法复用用户登录会话的问题时使用。
agent_created: true
---

# 浏览器控制桥（browser-bridge）

让外部程序操作**用户此刻正在用的那个浏览器窗口**。

## 站点自动注入（AUTO_INJECT）

除了"下发一条执行一条"，桥还支持**规则化自动注入**：页面加载 / SPA 路由变化时，
主动把辅助脚本注入到命中的页面 —— 用户完全不需要参与。

| 位置 | 作用 |
|---|---|
| `AUTO_INJECT` 规则表（`browser_bridge.user.js`） | 页面加载 / `hashchange` / 2.5s 兜底时按 `match()` 判断并注入 `code` |

要点：

- **幂等**：注入脚本在页面上留一个版本标记（如 `window.__AUTONEXT__ = '1.2'`），
  已注入时立即返回 `already`，不会重复挂监听/重复切换。
- **注入代码要能自等待**：SPA 组件是懒渲染的，注入时目标组件可能还不存在 ——
  用 `setInterval` + "每次重新查找组件"的写法，别在注入当期就取引用。
- **注入只发生在页面加载侧**。曾试过"服务端定时扫描 `/tabs` + 下发指令"的守护线程，
  已移除：多一个常驻线程不划算，且后台标签页轮询被冻结、指令只会堆队列。
- **脚本自身的更新**：给 user.js 声明 `@updateURL` / `@downloadURL` 指向本服务的
  `/install.user.js`，TM 才能静默自动更新。
  ⚠️ 旧版脚本若没这两个字段，TM 找不到更新源，**必须先人工装一次带该字段的版本**；
  这一步**无法自动化** —— TM 的安装确认是扩展原生 UI，网页脚本点不到
  （`script_installation.php` 中间页上 `query button` 返回 0，页面自己写着"不是给用户直接看的"）。
  最轻的人工动作是在 TM 编辑器里给旧脚本补两行 `@updateURL` / `@downloadURL`，之后永久自动。

## 什么时候用这个

| 场景 | 用什么 |
|---|---|
| 要操作**用户已登录**的页面，不想处理 Cookie/Token | **本技能** ✅ |
| 用户浏览器没开调试端口、又不想重启（会打断他的会话） | **本技能** ✅ |
| 目标站点有强反自动化（CDP 特征被检测） | **本技能** ✅（脚本在正常页面上下文里跑） |
| 从零跑一段可复现的 E2E 测试 | Playwright 独立实例更合适 |
| 需要**并行多实例**、无头跑 | Playwright 更合适 |

核心优势一句话：**脚本跑在用户自己的浏览器会话里，天然带着登录态**，所以不碰任何凭证。

## 三个组件

| 文件 | 角色 |
|---|---|
| `scripts/browser_bridge.py` | 本地常驻服务（默认 `127.0.0.1:8791`）。排队指令、等回执。**零依赖**，只用 Python 标准库 |
| `scripts/browser_bridge.user.js` | 油猴脚本。连上服务后不断领指令 → 在页面里执行 → 把结果回传 |
| `references/使用说明.md` | 给用户看的完整文档（安装步骤、设计取舍、安全边界） |

架构：

```
┌─────────────────┐   HTTP 长轮询    ┌──────────────────────────┐
│ browser_bridge  │ ◄──────────────► │ 用户的浏览器              │
│ .py（本地服务）  │  127.0.0.1:8791  │  └ Tampermonkey          │
└─────────────────┘                  │     └ browser_bridge.user.js │
        ▲                            └──────────────────────────┘
        │ python browser_bridge.py send <命令>
   AI / 终端
```

## Step 0 — 先判断是不是该用它

```bash
netstat -ano | grep -E "9222|9223|9333"     # 有没有现成的调试端口
```

- **有调试端口** → 直接用 CDP / Playwright `connect_over_cdp`，更简单，不用装脚本。
- **没端口、且用户不想重启浏览器** → 走本技能。

## Step 1 — 启动服务

```bash
python scripts/browser_bridge.py serve                # 默认 8791
python scripts/browser_bridge.py serve --port 9000    # 自定义端口
```

前台运行、常驻。**建议后台起**（`run_in_background`），否则会占住终端。

启动后有两个便利入口：

| 地址 | 用途 |
|---|---|
| `http://127.0.0.1:8791/` | 状态面板：服务状态 + 已接入标签页 + 安装按钮 |
| `http://127.0.0.1:8791/install.user.js` | 油猴一键安装入口 |

> 改端口的话，要同步改 `browser_bridge.user.js` 顶部的 `BRIDGE_PORT`。

## Step 2 — 装油猴脚本（只需一次，但要用户配合）

先检查环境：

```bash
# 油猴装了没（Edge）
ls "C:/Users/za2211/AppData/Local/Microsoft/Edge/User Data/Default/Extensions" | grep -i iikmkjmpaadaobahmlepeloendndfphd
```

- **没装** → 让用户装 [Tampermonkey](https://www.tampermonkey.net/)。
- **装了** → 让用户打开 `http://127.0.0.1:8791/`，点页面上的安装按钮，Tampermonkey 会弹出安装页，点「安装」。

**必须告诉用户的两件事**（这两条决定成败）：

1. **装完要刷新页面。** 油猴脚本只在页面加载时执行一次；安装之前就开着的标签页永远不会自动挂上脚本。这是设计使然，不是 bug。
2. **Edge / Chrome 上要开「开发人员模式」**（`edge://extensions` / `chrome://extensions` 左下角），Tampermonkey 5.x 跑用户脚本需要它。

刷新后页面**左下角**出现绿色小标签 `⚡bridge 已连接` = 成功。

## Step 3 — 验证接入

```bash
python scripts/browser_bridge.py tabs
```

有输出（带 `tab` / `url` / `title` / `idle_s`）= 通了。空表 = 没接入，去 Step 2 排障。

拿到 `tab` id 后，操作多标签页时用 `--tab <id>` 精确指定。

> `idle_s` 是「距最近一次轮询的秒数」。**只有前台标签页会保持 `idle_s` 接近 0**；
> 后台标签页的 `idle_s` 会一直涨 —— 这是正常现象，见下面的重要规则。

## 推荐的 Agent 操作节奏

1. `tabs` —— 确认目标页在线且 `idle_s` 很小（＝在前台）。
2. 若目标页不在前台：**请用户切过去**，不要反复重试空等。
3. `send info` —— 确认 URL / 滚动位置符合预期。
4. `send query` —— 拿到真实存在的元素与文字，**别猜 selector**。
5. `send click` / `send type` —— 执行动作。
6. `send text` / `wait` —— 验证副作用。

## ⚠️ 最重要的操作规则：命令只送达前台标签页

**Chromium 会冻结 / 节流后台标签页**（Edge 的「睡眠标签页」、效率模式会加剧），后台页面的轮询会完全停止。

实测（Edge 真实浏览器，75 秒采样）：前台标签页轮询 6 次且连续无间隔；同时打开的另外 3 个后台标签页轮询 **0 次**。

所以：

> **要操作哪个页面，就先让用户把那个标签页切到最前**，再发命令。

命令不会丢 —— 它留在服务端队列里。用户切过去之后会自动补送。因此：

- 发命令前先 `tabs`，看目标页在不在、`idle_s` 是不是很小。
- 报「浏览器未在 Ns 内回执」且 `tabs` 里**能看到**目标页 → 99% 是它不在前台，让用户切过去，然后重发（或加大 `--timeout`）。
- 报同样错误且 `tabs` **是空的** → 才是脚本/刷新/开发人员模式的问题。

排查利器：

```bash
BRIDGE_DEBUG=1 python scripts/browser_bridge.py serve     # 打印每次轮询与回执
```

## 命令全表

```bash
python scripts/browser_bridge.py tabs                            # 列出接入的标签页
python scripts/browser_bridge.py send info                       # URL/标题/视口/滚动位置
python scripts/browser_bridge.py send text                       # 整页可见文字
python scripts/browser_bridge.py send text '{"selector":".article","limit":5000}'
python scripts/browser_bridge.py send html '{"selector":"#app","limit":3000}'
python scripts/browser_bridge.py send query '{"selector":"button","limit":30}'   # 列出元素+坐标
python scripts/browser_bridge.py send click '{"selector":"#submit"}'             # 点（自动滚动+高亮）
python scripts/browser_bridge.py send click '{"text":"登录"}'                     # 按可见文字点
python scripts/browser_bridge.py send click '{"selector":".item","index":2}'      # 第 3 个
python scripts/browser_bridge.py send click '{"xy":[420,300]}'                    # 按屏幕坐标点
python scripts/browser_bridge.py send dblclick '{"selector":".row"}'
python scripts/browser_bridge.py send type '{"selector":"#q","text":"关键词","submit":true}'
python scripts/browser_bridge.py send key '{"key":"Enter"}'                       # Enter/Tab/Escape/ArrowUp/ArrowDown/Backspace
python scripts/browser_bridge.py send scroll '{"y":1200}'                         # 或 {"selector":".x"} / {"dy":600}
python scripts/browser_bridge.py send wait '{"selector":".result","timeout":10000}'  # state:"hidden" 等消失
python scripts/browser_bridge.py send eval '{"expr":"document.querySelectorAll(\"tr\").length"}'
python scripts/browser_bridge.py send nav '{"url":"https://example.com"}'
python scripts/browser_bridge.py send highlight '{"selector":"h1","ms":3000}'     # 蓝框标出，让用户看见
python scripts/browser_bridge.py send off                                         # 关掉本页面的桥（刷新恢复）
```

元素定位三选一：`selector`（可加 `index`）、`text`（可见文字，先精确后包含）、`xy`（屏幕坐标）。

**统一返回 JSON**：成功 `{"ok":true,"data":{...}}`，失败 `{"ok":false,"error":"找不到元素: #nope"}`。
退出码：成功 `0`、失败 `1`、连不上服务 `2`。

## 操作配方（照着做）

### 读页面

```bash
B="python scripts/browser_bridge.py"
$B tabs                                            # 1. 确认接的是哪个标签页
$B send info                                       # 2. 确认页面/滚动位置对不对
$B send text '{"limit":3000}'                      # 3. 读正文
```

### 找元素再点（不要瞎猜 selector）

```bash
$B send query '{"selector":"a,button","limit":40}'      # 先列出真实存在的元素和文字
$B send click '{"text":"下一页"}'                        # 再用可见文字点，比猜 selector 稳
$B send text '{"selector":".list","limit":800}'         # 点完验证副作用
```

### 填表单

```bash
$B send type '{"selector":"input[name=q]","text":"搜索词"}'
$B send key  '{"key":"Enter"}'
$B send wait '{"selector":".results","timeout":8000}'    # 等结果出现
```

### 在用户面前标出来

```bash
$B send highlight '{"selector":".target","ms":4000}'
```

每次 `click` / `type` 也会自动滚动到可见 + 蓝色描边 —— 用户能实时看见在动哪个元素，不是黑箱。

### 多标签页

```bash
$B send info --tab mudrvf14-kx3eo5
```

## 排障

| 现象 | 原因 / 处理 |
|---|---|
| `tabs` 空表 | 脚本没装 / 装了但**没刷新页面** / 开发人员模式没开 |
| 徽标是**红色**「断开」 | 脚本在跑、连不上服务 → 服务没启动，或 `BRIDGE_PORT` 与 `serve --port` 不一致 |
| 徽标**完全没有** | 脚本没执行：检查油猴里该脚本是否启用、`@match` 是否覆盖当前站点 |
| `send` 报「浏览器未在 Ns 内回执」 | 先看 `tabs`：**有目标页** → 它不在前台（切过去即可）；**空表** → 脚本没装/没刷新/开发人员模式没开 |
| 想确认脚本真装进油猴了 | 在扩展存储里搜脚本名：`Edge/User Data/Default/Local Extension Settings/iikmkjmpaadaobahmlepeloendndfphd/`，能看到 `"enabled":true`、`@connect`、`@grant` |
| `type` 填了没反应 / 框架不认 | 已内置处理（原生 setter + 派发 `input`/`change`）。若是自定义富文本编辑器，改用 `eval` 调它自己的 API |

## 已知坑（踩过的）

1. **后台标签页不会轮询** —— 最大的限制。切前台再操作，见上面的重要规则。
2. **装完必须刷新** —— 最高频的"装了但没接入"原因，见 Step 2。
3. **`type` 不能直接改 `el.value`** —— Vue/React 受控组件不认，必须走原生 setter 再派发 `input`/`change`（已实现）。
4. **别用 WebSocket** —— https 页面对 `ws://127.0.0.1` 有混合内容限制会被拦；长轮询走 `GM_xmlhttpRequest`，属扩展级请求，绕开页面 CSP 与混合内容限制（已实现）。
5. **服务端要吞 `ConnectionAbortedError`** —— 标签页在长轮询挂起期间被关闭/跳转是常态，不处理会满屏异常栈（已实现）。
6. **`tabs` / `send` 连不上服务时要给一句人话** —— 用户最常见的误操作是忘了 `serve`，不要甩异常栈（已实现，退出码 2）。
7. **操作前先 `query` 别猜 selector** —— 目标站点的 class 名常是混淆的（`a3f2b1`），靠可见文字定位更稳。
8. **`taskkill //F //IM msedge.exe` 会连用户正在用的 Edge 一起关掉** —— 只在明确要关自己起的实例时用，且按 PID 或窗口标题过滤。

## 安全边界（要主动告知用户）

- 服务只绑 `127.0.0.1`，局域网/公网访问不到。
- 但**本机上任何程序**都能访问这个端口。用完停服务；长期不用就禁用油猴脚本。
- 脚本默认 `@match *://*/*`，**能读用户打开的任何页面并执行任意 JS**。只在自己信任的机器上装。
  - 想收窄：把脚本头部 `@match` 改成目标站点，如 `@match https://example.com/*`。
  - 想在某个站点临时关掉：该站点控制台执行 `localStorage.setItem('bridge_off_<域名>','1')` 后刷新。
- `@noframes` 已开，不会注入 iframe。

## 交付给用户时

给用户 `references/使用说明.md`（含安装、命令清单、设计取舍、安全边界），并明确提示 Step 2 的两个前提（刷新页面 + 开发人员模式）。

# 浏览器控制桥 · browser-bridge

让 AI / 命令行**直接操作你此刻正在用的那个浏览器窗口** —— 读页面、点按钮、填表单、跳转、执行 JS。

不需要开远程调试端口，不需要重启浏览器，**也不需要导出任何登录凭证**。

```
┌─────────────────┐   HTTP 长轮询    ┌──────────────────────────────┐
│ browser_bridge  │ ◄──────────────► │ 你的浏览器                    │
│ .py（本地服务）  │  127.0.0.1:8791  │  └ Tampermonkey              │
└─────────────────┘                  │     └ browser_bridge.user.js │
        ▲                            └──────────────────────────────┘
        │ python browser_bridge.py send <命令>
   AI / 终端
```

## 为什么需要它

Chromium 系浏览器（Chrome / Edge）**无法被外部程序附加到已经运行的实例**——除非它启动时就带了 `--remote-debugging-port`。这是浏览器的安全设计：运行中的实例对外完全封闭。

但**跑在浏览器内部的脚本**天生拥有一切权限。于是把这个能力拆成两半：

- 服务端在本地开一个 HTTP 服务，负责排队指令、等回执；
- 油猴脚本跑在你自己的浏览器会话里，领指令、执行、回传。

脚本在你的会话里，所以**天然带着登录态** —— 不需要 Cookie、不需要 Token、不需要调试端口。

## 三个文件

| 文件 | 角色 |
|---|---|
| `scripts/browser_bridge.py` | 本地常驻服务（默认 `127.0.0.1:8791`）。**零依赖**，只用 Python 标准库 |
| `scripts/browser_bridge.user.js` | 油猴脚本，连接服务并执行指令 |
| `SKILL.md` | 给 AI Agent 用的技能定义（可整体放进 `~/.workbuddy/skills/browser-bridge/`） |

## 快速开始

### 1. 启动服务

```bash
python scripts/browser_bridge.py serve             # 默认 8791 端口
python scripts/browser_bridge.py serve --port 9000
```

### 2. 安装油猴脚本

浏览器打开 → **http://127.0.0.1:8791/**

页面上点「点这里安装 browser_bridge.user.js」→ Tampermonkey 弹出安装页 → 点「安装」。

> 没反应？打开 `edge://extensions`（或 `chrome://extensions`）确认「**开发人员模式**」已开启
> —— Tampermonkey 5.x 在 Edge / Chrome 上运行用户脚本需要它。

### 3. 刷新页面

**这一步不能省。** 油猴脚本只在页面加载时执行一次，安装之前就打开的标签页不会自动挂上脚本。

刷新后页面左下角出现绿色 `⚡bridge 已连接` 即成功。

### 4. 开始用

```bash
python scripts/browser_bridge.py tabs              # 看有哪些标签页接进来了
python scripts/browser_bridge.py send info         # 读页面 URL / 标题 / 视口 / 滚动位置
python scripts/browser_bridge.py send text         # 读整页可见文字
```

## 命令清单

```bash
python scripts/browser_bridge.py tabs                            # 列出已连接的标签页
python scripts/browser_bridge.py send info                       # 页面 URL/标题/视口/滚动
python scripts/browser_bridge.py send text                       # 整页可见文字
python scripts/browser_bridge.py send text  '{"selector":".article","limit":5000}'
python scripts/browser_bridge.py send html  '{"selector":"#app","limit":3000}'
python scripts/browser_bridge.py send query '{"selector":"button","limit":30}'   # 列出元素+坐标
python scripts/browser_bridge.py send click '{"selector":"#submit"}'             # 点（自动滚动+高亮）
python scripts/browser_bridge.py send click '{"text":"登录"}'                     # 按可见文字点
python scripts/browser_bridge.py send click '{"selector":".item","index":2}'      # 第 3 个
python scripts/browser_bridge.py send click '{"xy":[420,300]}'                    # 按坐标点
python scripts/browser_bridge.py send dblclick '{"selector":".row"}'
python scripts/browser_bridge.py send type  '{"selector":"#q","text":"关键词","submit":true}'
python scripts/browser_bridge.py send key   '{"key":"Enter"}'
python scripts/browser_bridge.py send scroll '{"y":1200}'
python scripts/browser_bridge.py send wait  '{"selector":".result","timeout":10000}'
python scripts/browser_bridge.py send eval  '{"expr":"document.querySelectorAll(\"tr\").length"}'
python scripts/browser_bridge.py send nav   '{"url":"https://example.com"}'
python scripts/browser_bridge.py send highlight '{"selector":"h1","ms":3000}'    # 蓝框标出
python scripts/browser_bridge.py send off                                        # 关闭本页面的桥
```

元素定位三选一：`selector`（可加 `index`）、`text`（可见文字，先精确后包含）、`xy`（屏幕坐标）。

**返回统一是 JSON**：成功 `{"ok":true,"data":{...}}`，失败 `{"ok":false,"error":"找不到元素: #nope"}`。
退出码：成功 `0`、失败 `1`、连不上服务 `2`。

多标签页时用 `--tab <id>` 指定目标。

## ⚠️ 重要限制：命令只能送达前台标签页

**Chromium 会冻结 / 节流后台标签页**（Edge 的「睡眠标签页」、效率模式会加剧这一点），后台页面的轮询会完全停止。

实测数据（Edge，真实浏览器，75 秒采样）：前台标签页轮询 6 次、连续无间隔；同时打开的另外 3 个后台标签页轮询 **0 次**。

所以使用规则很简单：

> **要操作哪个页面，就把那个标签页切到最前。**

如果命令超时且 `tabs` 里能看到目标页，几乎一定是它不在前台——切过去，命令会自动补送（命令在服务端队列里等着，不会丢）。

排查用：

```bash
BRIDGE_DEBUG=1 python scripts/browser_bridge.py serve     # 打印每次轮询与回执
```

## 设计取舍

| 选择 | 原因 |
|---|---|
| **HTTP 长轮询**，不用 WebSocket | https 页面对 `ws://127.0.0.1` 有混合内容限制会被浏览器拦；长轮询走 `GM_xmlhttpRequest`，属扩展级请求，绕开页面 CSP 与混合内容限制 |
| **零依赖** | 只用 Python 标准库，不用装任何包 |
| **不取浏览器凭证** | 脚本跑在你自己的会话里，天然带登录态，不需要 Cookie / Token / 调试端口 |
| **`type` 走原生 setter + `input`/`change`** | React / Vue 的受控组件直接改 `el.value` 不生效，必须走原生 setter 再派发事件 |
| **点击前自动滚动 + 高亮** | 你能实时看见它在动哪个元素，不是黑箱 |

## 安全边界

- 服务只绑定 `127.0.0.1`，局域网 / 公网访问不到。
- 但**本机上任何程序**都能访问这个端口。用完请停掉服务；长期不用就禁用油猴脚本。
- 脚本默认 `@match *://*/*`，**能读取你打开的任何页面的内容并执行任意 JS**。请只在自己信任的机器上装。
  - 收窄范围：把脚本头部改成 `@match https://example.com/*`。
  - 单个站点临时关闭：该站点控制台执行 `localStorage.setItem('bridge_off_<域名>','1')` 后刷新。
- `@noframes` 已开启，不会注入到 iframe。

## 排障

| 现象 | 原因 |
|---|---|
| `tabs` 空表 | 脚本没装 / 装了但**没刷新页面** / 开发人员模式没开 |
| 徽标是**红色**「断开」 | 脚本在跑但连不上服务 → 服务没启动，或 `BRIDGE_PORT` 与 `serve --port` 不一致 |
| 徽标**完全没有** | 脚本没执行：检查油猴里脚本是否启用、`@match` 是否覆盖当前站点 |
| `send` 报「浏览器未在 Ns 内回执」 | **目标标签页不在前台**（最常见）；或该页面被 `off` 关过（刷新恢复） |
| 想确认脚本真装进油猴了 | 在扩展存储里搜脚本名：`Edge/User Data/Default/Local Extension Settings/iikmkjmpaadaobahmlepeloendndfphd/` |

## 作为 AI 技能使用

`SKILL.md` 就是技能定义。装到 Agent 的技能目录即可复用：

```bash
mkdir -p ~/.workbuddy/skills/browser-bridge
cp -r SKILL.md scripts references ~/.workbuddy/skills/browser-bridge/
```

## License

MIT

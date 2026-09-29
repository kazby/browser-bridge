#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
浏览器控制桥 · 服务端
====================
在 127.0.0.1 上开一个常驻服务，配合油猴脚本(browser_bridge.user.js)，
让 AI/命令行能够操作你正在使用的浏览器里当前打开的页面。

传输方式用 HTTP 长轮询（而不是 WebSocket）：
  - 零依赖，只用 Python 标准库
  - 绕开 https 页面对 ws:// 的混合内容限制
  - 油猴脚本用 GM_xmlhttpRequest 发请求，不受页面 CSP 限制

用法
----
    python browser_bridge.py serve                 # 前台启动服务
    python browser_bridge.py serve --port 8791
    python browser_bridge.py tabs                  # 列出已连接的标签页
    python browser_bridge.py send info             # 取页面信息
    python browser_bridge.py send text             # 取页面可见文字
    python browser_bridge.py send query '{"selector":".btn"}'
    python browser_bridge.py send click '{"selector":"#submit"}'
    python browser_bridge.py send type '{"selector":"#q","text":"hello"}'
    python browser_bridge.py send eval '{"expr":"document.title"}'
    python browser_bridge.py send wait '{"selector":".done","timeout":8000}'
    python browser_bridge.py send nav  '{"url":"https://example.com"}'
    python browser_bridge.py send highlight '{"selector":"h1"}'
    python browser_bridge.py send key  '{"key":"Enter"}'
    python browser_bridge.py send scroll '{"y":800}'

重要限制
--------
命令只能送达**处于前台**的标签页。Chromium 会冻结/节流后台标签页的定时器与网络轮询，
实测（Edge，75s 采样）后台标签页轮询次数为 0。所以：**要操作哪个页面，就把那个标签页切到最前。**

排查用：`BRIDGE_DEBUG=1 python browser_bridge.py serve` 会打印每次轮询与回执。
"""

import argparse
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_PORT = 8791
POLL_HOLD = 25           # 长轮询单次挂起秒数
DEFAULT_TIMEOUT = 30     # CLI 等待浏览器回执的秒数
HERE = os.path.dirname(os.path.abspath(__file__))
USERSCRIPT = os.path.join(HERE, "browser_bridge.user.js")

# 设 BRIDGE_DEBUG=1 可打印每次轮询/回执，用于排查"标签页在线但收不到命令"
DEBUG = os.environ.get("BRIDGE_DEBUG") == "1"


def dlog(*parts):
    if DEBUG:
        print("[dbg]", *parts, flush=True)


STALE_AFTER = 90   # 秒：标签页超过这么久没轮询，视为已关闭并回收


class Hub:
    """服务器共享状态：命令队列 / 待回收执 / 在线标签页"""

    def __init__(self):
        self.lock = threading.Lock()
        self.queues = {}        # tab_id -> deque(cmd)
        self.broadcast = deque()  # 未指定目标时投递到这里
        self.results = {}       # cmd_id -> (event, payload)
        self.tabs = {}          # tab_id -> {url,title,seen,last}
        self.seq = 0

    def next_id(self):
        with self.lock:
            self.seq += 1
            return self.seq

    def submit(self, cmd, args, tab=None, timeout=DEFAULT_TIMEOUT):
        cid = self.next_id()
        item = {"id": cid, "cmd": cmd, "args": args or {}}
        ev = threading.Event()
        with self.lock:
            self.results[cid] = [ev, None]
            if tab and tab in self.queues:
                self.queues[tab].append(item)
                dlog("submit id=%s → 定向队列 %s" % (cid, tab[:16]))
            else:
                self.broadcast.append(item)
                dlog("submit id=%s → 广播队列（在线标签页 %d 个）" % (cid, len(self.tabs)))
        if not ev.wait(timeout):
            with self.lock:
                self.results.pop(cid, None)
            dlog("submit id=%s 等待回执超时" % cid)
            return {"ok": False,
                    "error": "浏览器未在 %ss 内回执" % timeout,
                    "hint": "① 命令只送达**前台**标签页——浏览器会冻结后台标签页的轮询，请把目标页切到最前；"
                            "② 该页面需刷新过一次（脚本仅在页面加载时挂载）；"
                            "③ 服务端加 BRIDGE_DEBUG=1 重启可看轮询详情"}
        with self.lock:
            payload = self.results.pop(cid, [None, None])[1]
        return payload or {"ok": False, "error": "空回执"}

    def put_result(self, cid, payload):
        with self.lock:
            rec = self.results.get(cid)
            if rec:
                rec[1] = payload
                rec[0].set()

    def take_command(self, tab_id, url=None, title=None, hold=POLL_HOLD):
        """给某个标签页取下一条命令；带注册/心跳"""
        deadline = time.time() + hold
        if url is not None or title is not None:
            with self.lock:
                rec = self.tabs.setdefault(tab_id, {})
                if url is not None:
                    rec["url"] = url
                if title is not None:
                    rec["title"] = title
                rec["seen"] = time.time()
        while True:
            with self.lock:
                rec = self.tabs.setdefault(tab_id, {})
                rec["seen"] = time.time()
                if tab_id not in self.queues:
                    self.queues[tab_id] = deque()
                if self.broadcast:
                    item = self.broadcast.popleft()
                    dlog("poll", tab_id[:16], "→ 取到广播命令", item.get("cmd"), item.get("id"))
                    return item
                if self.queues[tab_id]:
                    item = self.queues[tab_id].popleft()
                    dlog("poll", tab_id[:16], "→ 取到定向命令", item.get("cmd"), item.get("id"))
                    return item
            if time.time() >= deadline:
                dlog("poll", tab_id[:16], "→ 挂起 %ss 超时，无命令" % hold)
                return None
            time.sleep(0.12)

    def reap(self, stale_after=None):
        """回收"僵尸标签页"：已关闭、但服务端还留着记录的页面。

        标签页关闭后不会再轮询，可 self.tabs 里的记录还挂着（idle_s 一直涨），
        于是 tabs / 状态面板会显示"已关闭的页面还开着"。超过阈值即回收，
        连带该 tab 的待发队列一起丢弃——命令本就只保证送达在线的页面。
        """
        limit = STALE_AFTER if stale_after is None else stale_after
        now = time.time()
        with self.lock:
            stale = [k for k, v in self.tabs.items()
                     if now - v.get("seen", now) > limit]
            for k in stale:
                self.tabs.pop(k, None)
                self.queues.pop(k, None)
        if stale:
            dlog("reap: 回收僵尸标签页 %s" % ", ".join(k[:12] for k in stale))
        return stale

    def snapshot(self):
        self.reap()
        now = time.time()
        with self.lock:
            return [{"tab": k, "url": v.get("url"), "title": v.get("title"),
                     "idle_s": round(now - v.get("seen", now), 1)}
                    for k, v in self.tabs.items()]


HUB = Hub()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Headers", "*")
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
            # 标签页在长轮询挂起期间被关闭/跳转是常态，静默处理
            self.close_connection = True

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if not n:
            return {}
        try:
            return json.loads(self.rfile.read(n).decode("utf-8"))
        except Exception:
            return {}

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _text(self, body, ctype, code=200):
        raw = body.encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
            self.close_connection = True

    def _sheet(self, port):
        tabs = HUB.snapshot()
        rows = "".join(
            "<tr><td><code>%s</code></td><td>%s</td><td>%s</td><td>%ss 前</td></tr>"
            % (t["tab"], (t["title"] or "")[:40], (t["url"] or "")[:70], t["idle_s"])
            for t in tabs) or '<tr><td colspan="4" style="color:#999">暂无标签页接入 —— 脚本还没装？</td></tr>'
        return f"""<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>浏览器控制桥</title><style>
body{{font:15px/1.9 -apple-system,"Microsoft YaHei",sans-serif;max-width:820px;margin:40px auto;padding:0 20px;color:#1f2329}}
h1{{font-size:20px}}h2{{font-size:15px;margin-top:28px}}
a.btn{{display:inline-block;background:#1664ff;color:#fff;padding:10px 20px;border-radius:9px;text-decoration:none;font-weight:600}}
code{{background:#f2f4f7;padding:1px 6px;border-radius:5px}}
table{{border-collapse:collapse;width:100%;font-size:13.5px}}
td,th{{border:1px solid #e6e8eb;padding:7px 10px;text-align:left}}
.ok{{color:#00a870;font-weight:600}}.bad{{color:#e5484d;font-weight:600}}
ol{{padding-left:22px}}li{{margin:4px 0}}
</style></head><body>
<h1>浏览器控制桥</h1>
<p>服务状态：<span class="ok">运行中</span>（127.0.0.1:{port}）　已接入标签页：<b>{len(tabs)}</b></p>
<h2>① 安装油猴脚本（只需一次）</h2>
<p><a class="btn" href="/install.user.js">点这里安装 browser_bridge.user.js</a></p>
<ol>
  <li>点上面的按钮，Tampermonkey 会弹出安装页 → 点「<b>安装</b>」</li>
  <li>装完刷新你正在用的那个页面，左下角出现 <span class="ok">⚡bridge 已连接</span> 就成功了</li>
  <li>如果没反应：打开 <code>edge://extensions</code> 确认「<b>开发人员模式</b>」是打开的（Tampermonkey 5.x 在 Edge/Chrome 上跑脚本需要它）</li>
</ol>
<h2>② 当前接入的标签页</h2>
<table><tr><th>标签页 ID</th><th>标题</th><th>网址</th><th>最后心跳</th></tr>{rows}</table>
<h2>③ 开始用</h2>
<p>另开终端：<code>python browser_bridge.py tabs</code> / <code>python browser_bridge.py send info</code></p>
</body></html>"""

    def do_GET(self):
        path = self.path.split("?")[0]
        if path in ("/", "/index.html"):
            return self._text(self._sheet(self.server.server_address[1]),
                              "text/html; charset=utf-8")
        if path == "/install.user.js":
            # Tampermonkey 会拦截以 .user.js 结尾的导航，弹出一键安装
            if not os.path.isfile(USERSCRIPT):
                return self._json({"ok": False, "error": "找不到 " + USERSCRIPT}, 404)
            with open(USERSCRIPT, encoding="utf-8") as f:
                return self._text(f.read(), "text/javascript; charset=utf-8")
        if path == "/tabs":
            return self._json({"ok": True, "tabs": HUB.snapshot()})
        if path == "/poll":
            q = {}
            if "?" in self.path:
                for kv in self.path.split("?", 1)[1].split("&"):
                    if "=" in kv:
                        k, v = kv.split("=", 1)
                        q[k] = urllib.parse.unquote_plus(v)
            tab = q.get("tab") or "default"
            dlog("/poll 到达 tab=%s url=%s" % (tab[:16], (q.get("url") or "")[:60]))
            cmd = HUB.take_command(tab, q.get("url"), q.get("title"))
            return self._json({"ok": True, "cmd": cmd})
        if path == "/health":
            return self._json({"ok": True, "tabs": len(HUB.snapshot())})
        return self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self):
        path = self.path.split("?")[0]
        data = self._body()
        if path == "/result":
            dlog("/result 到达 id=%s ok=%s" % (data.get("id"), data.get("ok")))
            HUB.put_result(data.get("id"), data)
            return self._json({"ok": True})
        if path == "/send":
            dlog("/send 请求 cmd=%s tab=%s" % (data.get("cmd"), (data.get("tab") or "-")[:16]))
            r = HUB.submit(data.get("cmd"), data.get("args"),
                           tab=data.get("tab"), timeout=int(data.get("timeout") or DEFAULT_TIMEOUT))
            return self._json(r)
        return self._json({"ok": False, "error": "not found"}, 404)


class QuietServer(ThreadingHTTPServer):
    """客户端中途断开（关标签页/跳转）是常态，不要让 socketserver 打异常栈"""
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request, client_address):
        import sys as _sys
        et, ev = _sys.exc_info()[:2]
        if et and issubclass(et, (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError)):
            return
        super().handle_error(request, client_address)


def serve(port):
    srv = QuietServer(("127.0.0.1", port), Handler)
    print(f"[bridge] 服务已启动 → http://127.0.0.1:{port}")
    print(f"[bridge] 一键安装脚本 → http://127.0.0.1:{port}/install.user.js")
    print(f"[bridge] 状态面板     → http://127.0.0.1:{port}/")
    print("[bridge] 等待浏览器标签页接入…  Ctrl+C 退出")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n[bridge] 已停止")
    finally:
        srv.server_close()


def call(port, path, payload=None, timeout=90):
    url = f"http://127.0.0.1:{port}{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data,
                                headers={"Content-Type": "application/json"},
                                method="POST" if data is not None else "GET")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def _fail_connect(exc):
    """连不上服务是用户最常见的误操作（忘了 serve），给一句人话而不是异常栈"""
    print(json.dumps({"ok": False, "error": "连不上桥服务: %s" % exc,
                      "hint": "先运行 python browser_bridge.py serve"}, ensure_ascii=False))
    sys.exit(2)


def main():
    ap = argparse.ArgumentParser(description="浏览器控制桥")
    sub = ap.add_subparsers(dest="mode")

    p_serve = sub.add_parser("serve", help="启动服务")
    p_serve.add_argument("--port", type=int, default=DEFAULT_PORT)

    p_tabs = sub.add_parser("tabs", help="列出已连接的标签页")
    p_tabs.add_argument("--port", type=int, default=DEFAULT_PORT)

    p_send = sub.add_parser("send", help="发送指令到浏览器")
    p_send.add_argument("cmd")
    p_send.add_argument("args", nargs="?", default="{}")
    p_send.add_argument("--port", type=int, default=DEFAULT_PORT)
    p_send.add_argument("--tab", default=None)
    p_send.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT)

    a = ap.parse_args()

    if a.mode in (None, "serve"):
        serve(getattr(a, "port", DEFAULT_PORT))
        return

    if a.mode == "tabs":
        try:
            res = call(a.port, "/tabs")
        except urllib.error.URLError as e:
            _fail_connect(e)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if a.mode == "send":
        try:
            args = json.loads(a.args) if a.args else {}
        except json.JSONDecodeError:
            args = {"expr": a.args} if a.cmd == "eval" else {}
        try:
            res = call(a.port, "/send", {"cmd": a.cmd, "args": args,
                                         "tab": a.tab, "timeout": a.timeout})
        except urllib.error.URLError as e:
            _fail_connect(e)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)


if __name__ == "__main__":
    main()

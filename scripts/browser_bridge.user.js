// ==UserScript==
// @name         浏览器控制桥 · 前端
// @namespace    local.browser.bridge
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/kazby/browser-bridge/main/scripts/browser_bridge.user.js
// @downloadURL  https://raw.githubusercontent.com/kazby/browser-bridge/main/scripts/browser_bridge.user.js
// @description  让本地 AI/命令行能够操作你当前浏览器里打开的页面（读取 DOM、点击、输入、跳转、执行 JS）。配合 browser_bridge.py 使用。
// @author       WorkBuddy
// @match        *://*/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ================= 配置 ================= */
  const BRIDGE_PORT = 8791;                       // 与 browser_bridge.py 的端口一致
  const BASE = `http://127.0.0.1:${BRIDGE_PORT}`;
  const POLL_HOLD = 25;                           // 与服务器协商的长轮询秒数
  const MAX_TEXT = 20000;                         // 单次返回文本上限
  const LS_OFF = 'bridge_off_' + location.host;   // 该站点是否手动关闭桥

  if (localStorage.getItem(LS_OFF) === '1') {
    console.log('[bridge] 本站已被手动关闭（localStorage.' + LS_OFF + '=1）');
    return;
  }

  const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  /* ================= 通信层 ================= */
  // 优先用 GM_xmlhttpRequest（不受页面 CSP / 混合内容限制），退化为 fetch
  function request(path, payload) {
    const url = BASE + path;
    const body = payload == null ? null : JSON.stringify(payload);
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        GM_xmlhttpRequest({
          method: body == null ? 'GET' : 'POST',
          url,
          data: body,
          headers: { 'Content-Type': 'application/json' },
          timeout: (POLL_HOLD + 15) * 1000,
          onload: r => {
            try { resolve(JSON.parse(r.responseText)); }
            catch (e) { reject(new Error('响应不是 JSON: ' + r.responseText.slice(0, 120))); }
          },
          onerror: () => reject(new Error('请求失败')),
          ontimeout: () => reject(new Error('请求超时'))
        });
      });
    }
    return fetch(url, {
      method: body == null ? 'GET' : 'POST',
      headers: body == null ? {} : { 'Content-Type': 'application/json' },
      body
    }).then(r => r.json());
  }

  function showBadge(ok) {
    let el = document.getElementById('__bridge_badge');
    if (!el) {
      el = document.createElement('div');
      el.id = '__bridge_badge';
      el.style.cssText = 'position:fixed;left:0;bottom:0;z-index:2147483647;font:11px/1.4 monospace;' +
        'padding:2px 7px;border-radius:0 6px 0 0;pointer-events:none;opacity:.9';
      (document.body || document.documentElement).appendChild(el);
    }
    el.textContent = '⚡bridge ' + (ok ? '已连接' : '断开');
    el.style.background = ok ? '#00a870' : '#e5484d';
    el.style.color = '#fff';
  }

  /* ================= 页面操作原语 ================= */
  function qs(sel, idx) {
    if (!sel) return null;
    const list = Array.from(document.querySelectorAll(sel));
    return list[idx || 0] || null;
  }

  function byText(text, sel) {
    const list = Array.from(document.querySelectorAll(sel || 'a,button,label,span,div,li,td,th'));
    const t = String(text).trim();
    return list.find(el => (el.innerText || el.textContent || '').trim() === t)
        || list.find(el => (el.innerText || el.textContent || '').includes(t)) || null;
  }

  function box(el) {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
  }

  function describe(el, i) {
    if (!el) return null;
    return {
      i: i, tag: el.tagName.toLowerCase(),
      id: el.id || null,
      cls: (el.className && String(el.className).slice(0, 120)) || null,
      text: ((el.innerText || el.textContent || '').trim().slice(0, 200)),
      bbox: box(el),
      href: el.getAttribute ? (el.getAttribute('href') || null) : null,
      value: ('value' in el && el.value != null) ? String(el.value).slice(0, 200) : null
    };
  }

  function resolveTarget(a) {
    if (a.element) return a.element;
    if (a.selector) {
      const el = qs(a.selector, a.index || 0);
      if (!el) throw new Error('找不到元素: ' + a.selector + (a.index ? ' [index=' + a.index + ']' : ''));
      return el;
    }
    if (a.text) {
      const el = byText(a.text, a.within);
      if (!el) throw new Error('找不到文本元素: ' + a.text);
      return el;
    }
    if (a.xy) return document.elementFromPoint(a.xy[0], a.xy[1]);
    throw new Error('需要提供 selector / text / xy 之一');
  }

  function fire(el, type, init) {
    const Ev = /^key/.test(type) ? W.KeyboardEvent : (/^mouse|click|dbl/.test(type) ? W.MouseEvent : W.Event);
    el.dispatchEvent(new Ev(type, Object.assign({ bubbles: true, cancelable: true, composed: true }, init || {})));
  }

  function highlight(el, ms) {
    const old = el.style.outline, oldOff = el.style.outlineOffset;
    el.style.outline = '3px solid #1664ff';
    el.style.outlineOffset = '2px';
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => { el.style.outline = old; el.style.outlineOffset = oldOff; }, ms || 1200);
  }

  // 原生 setter 赋值 + 事件序列，兼容 React/Vue 的受控组件
  function setValue(el, text) {
    const proto = el instanceof W.HTMLTextAreaElement ? W.HTMLTextAreaElement.prototype : W.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    el.focus();
    if (setter && setter.set) setter.set.call(el, text); else el.value = text;
    fire(el, 'input');
    fire(el, 'change');
  }

  async function waitFor(sel, timeout, state) {
    const end = Date.now() + (timeout || 8000);
    while (Date.now() < end) {
      const el = document.querySelector(sel);
      const ok = state === 'hidden' ? !el : !!el;
      if (ok) return el;
      await sleep(120);
    }
    throw new Error('等待超时: ' + sel);
  }

  /* ================= 指令表 ================= */
  const CMDS = {
    ping: () => ({ pong: true, tab: TAB_ID, url: location.href }),

    info: () => ({
      url: location.href, title: document.title, ready: document.readyState,
      viewport: { w: innerWidth, h: innerHeight },
      scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
      bodyHeight: document.body ? document.body.scrollHeight : null,
      selection: String(W.getSelection ? W.getSelection() : '').slice(0, 200)
    }),

    text: a => {
      const el = a.selector ? qs(a.selector, a.index || 0) : document.body;
      if (!el) throw new Error('找不到元素: ' + a.selector);
      const t = (el.innerText || el.textContent || '');
      return { text: t.slice(0, a.limit || MAX_TEXT), length: t.length,
               truncated: t.length > (a.limit || MAX_TEXT) };
    },

    html: a => {
      const el = a.selector ? qs(a.selector, a.index || 0) : document.documentElement;
      if (!el) throw new Error('找不到元素: ' + a.selector);
      const h = el.outerHTML || '';
      const lim = a.limit || MAX_TEXT;
      return { html: h.slice(0, lim), length: h.length, truncated: h.length > lim };
    },

    query: a => {
      const list = Array.from(document.querySelectorAll(a.selector || '*'));
      const lim = a.limit || 60;
      return { count: list.length, shown: Math.min(list.length, lim),
               items: list.slice(0, lim).map((el, i) => describe(el, i)) };
    },

    click: async a => {
      const el = resolveTarget(a);
      if (!el) throw new Error('点击目标为空');
      highlight(el, a.highlight === false ? 0 : 1200);
      await sleep(a.highlight === false ? 0 : 260);
      el.scrollIntoView({ block: 'center' });
      el.click();
      return { clicked: describe(el), url: location.href };
    },

    dblclick: async a => {
      const el = resolveTarget(a);
      el.scrollIntoView({ block: 'center' });
      fire(el, 'mousedown'); fire(el, 'mouseup'); fire(el, 'click');
      fire(el, 'mousedown', { detail: 2 }); fire(el, 'mouseup', { detail: 2 }); fire(el, 'dblclick', { detail: 2 });
      return { dblclicked: describe(el) };
    },

    type: async a => {
      const el = resolveTarget(a);
      el.scrollIntoView({ block: 'center' });
      highlight(el, a.highlight === false ? 0 : 1000);
      setValue(el, a.text == null ? '' : String(a.text));
      if (a.submit) {
        fire(el, 'keydown', { key: 'Enter', keyCode: 13 });
        fire(el, 'keypress', { key: 'Enter', keyCode: 13 });
        fire(el, 'keyup', { key: 'Enter', keyCode: 13 });
        if (el.form && el.form.requestSubmit) { try { el.form.requestSubmit(); } catch (e) {} }
      }
      return { typed: a.text, into: describe(el) };
    },

    key: async a => {
      const el = a.selector ? resolveTarget(a) : (document.activeElement || document.body);
      const k = a.key || 'Enter';
      const code = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38 }[k] || 0;
      ['keydown', 'keypress', 'keyup'].forEach(t => fire(el, t, { key: k, code: k, keyCode: code, which: code }));
      return { key: k, on: describe(el) };
    },

    scroll: async a => {
      const el = a.selector ? qs(a.selector, a.index || 0) : null;
      if (el) el.scrollIntoView({ block: a.block || 'center', behavior: a.smooth === false ? 'auto' : 'smooth' });
      else W.scrollTo({ top: a.y != null ? a.y : (a.dy ? scrollY + a.dy : scrollY), left: a.x != null ? a.x : scrollX,
                        behavior: a.smooth === false ? 'auto' : 'smooth' });
      await sleep(a.settle || 420);
      return { scroll: { x: Math.round(scrollX), y: Math.round(scrollY) } };
    },

    wait: async a => {
      const t0 = Date.now();
      const el = await waitFor(a.selector, a.timeout, a.state);
      return { waited_ms: Date.now() - t0, found: describe(el) };
    },

    highlight: async a => {
      const el = resolveTarget(a);
      highlight(el, a.ms || 2500);
      return { highlighted: describe(el) };
    },

    nav: async a => {
      if (a.url) location.href = a.url;
      return { navigating: location.href };
    },

    // 在页面上下文执行表达式，返回值需可 JSON 序列化
    eval: a => {
      const expr = a.expr != null ? a.expr : a.code;
      if (!expr) throw new Error('缺少 expr');
      const out = (0, W.eval).call(W, expr);      // 用页面 window 的 eval，可见页面的全局变量
      let safe;
      try { safe = JSON.parse(JSON.stringify(out)); } catch (e) { safe = String(out); }
      return { result: safe };
    },

    // 关闭本页面的桥（需刷新页面才恢复）
    off: () => {
      localStorage.setItem(LS_OFF, '1');
      running = false;
      return { off: true, note: '本页桥已关闭，刷新页面后恢复。要长期关闭请删掉脚本或改 @match' };
    }
  };

  /* ================= 站点自动注入 ================= */
  /*
   * 页面加载 / SPA 路由变化时，自动把辅助脚本注入到匹配的站点。
   * 用页面 window 的 eval 执行，语义等同手动下发 eval 指令，
   * 免去「每次开页面都要重新注入」的麻烦。
   *
   * 新增站点：往 AUTO_INJECT 里加一条即可
   *   id      规则名（日志用）
   *   flag    页面上的版本标记变量名，用于幂等判断
   *   version 版本号；页面上的 flag 与之相等时跳过注入
   *   match   () => boolean，判断当前页面是否需要注入
   *   code    注入的脚本源码（在页面上下文执行）
   */
  const AUTO_INJECT = [
    {
      id: 'labsafe-video-autonext',
      flag: '__AUTONEXT__',
      version: '1.2',
      match: () => location.host === 'labsafe.shiep.edu.cn' &&
                    location.hash.indexOf('/course/videoPlay') > -1,
      code: `
(function(){
  function findVP(){
    var a=document.querySelector("#app");
    if(!a||!a.__vue__)return null;
    var f=null;
    (function w(v,d){
      if(!v||f||d>16)return;
      var s=v.$data;
      if(s&&s.hearBeatForm!==undefined&&s.menu!==undefined){f=v;return}
      var cs=v.$children||[];
      for(var i=0;i<cs.length;i++)w(cs[i],d+1);
    })(a.__vue__,0);
    return f;
  }
  function flat(m){
    var o=[];
    (function w(ns){
      for(var i=0;i<ns.length;i++){
        var n=ns[i];
        n.children&&n.children.length?w(n.children):o.push(n);
      }
    })(m);
    return o;
  }
  window.__ATL=window.__ATL||[];
  window.__ATDN=window.__ATDN||{};
  if(window.__ATD)clearInterval(window.__ATD);
  if(window.__ATB)clearInterval(window.__ATB);
  /* 1s：把心跳上报的 id 拉平为当前小节 id（站点 bug：切节后不更新） */
  window.__ATD=setInterval(function(){
    try{
      var vp=findVP();if(!vp||!vp.$data)return;
      var s=vp.$data;
      if(s.hearBeatForm&&s.id&&s.hearBeatForm.id!==s.id)s.hearBeatForm.id=s.id;
    }catch(e){}
  },1000);
  /* 2s：视频播完自动切下一节并继续播放 */
  window.__ATB=setInterval(function(){
    try{
      var vp=findVP();if(!vp||window.__ATBZ)return;
      var v=document.querySelector("video");if(!v)return;
      if(!(v.ended||vp.$data.isEnd))return;
      var cur=vp.$data.id;
      if(window.__ATDN[cur])return;
      var f=flat(vp.$data.menu);var j=-1;
      for(var k=0;k<f.length;k++)if(f[k].id===cur)j=k;
      var nx=f[j+1];
      window.__ATDN[cur]=1;
      if(!nx)return;
      window.__ATBZ=1;
      window.__ATL.push(vp.$data.info.title+" => "+nx.name);
      vp.selectOk(nx);
      setTimeout(function(){
        var nv=document.querySelector("video");
        if(nv){try{nv.play()}catch(e){}}
        window.__ATBZ=0;
      },3000);
    }catch(e){window.__ATL.push("ERR:"+e.message)}
  },2000);
})();`
    }
  ];

  function runAutoInject() {
    for (const rule of AUTO_INJECT) {
      try {
        if (!rule.match()) continue;
        if (W[rule.flag] === rule.version) continue;   // 已注入且版本一致
        W[rule.flag] = rule.version;
        (0, W.eval).call(W, rule.code);
        console.log('[bridge] 已自动注入:', rule.id, rule.version);
      } catch (e) {
        console.log('[bridge] 自动注入失败:', rule.id, String(e && e.message || e));
      }
    }
  }

  /* ================= 主循环 ================= */
  let running = true;
  let consecutiveErrors = 0;

  async function loop() {
    while (running) {
      try {
        const r = await request(`/poll?tab=${encodeURIComponent(TAB_ID)}` +
                                `&url=${encodeURIComponent(location.href)}` +
                                `&title=${encodeURIComponent(document.title)}`, null);
        showBadge(true);
        consecutiveErrors = 0;
        const cmd = r && r.cmd;
        if (!cmd) continue;                       // 长轮询超时，继续下一轮

        let payload;
        try {
          const fn = CMDS[cmd.cmd];
          if (!fn) throw new Error('未知指令: ' + cmd.cmd);
          const data = await fn(cmd.args || {});
          payload = { ok: true, data: data, cmd: cmd.cmd, at: Date.now() };
        } catch (e) {
          payload = { ok: false, error: String(e && e.message || e), cmd: cmd.cmd, at: Date.now() };
        }
        payload.id = cmd.id;
        console.log('[bridge]', cmd.cmd, payload.ok ? '✓' : '✗', cmd.args || {}, payload.ok ? payload.data : payload.error);
        await request('/result', payload);
      } catch (e) {
        consecutiveErrors++;
        showBadge(false);
        console.log('[bridge] 连接异常（第 ' + consecutiveErrors + ' 次）:', String(e && e.message || e));
        if (running) await sleep(Math.min(1000 * consecutiveErrors, 6000));
      }
    }
  }

  request('/health', null).catch(() => {});       // 探活，顺便让徽标早点出现
  console.log('[bridge] 已启动，标签页 ID =', TAB_ID, '｜服务地址', BASE);

  runAutoInject();                                  // 页面加载即尝试自动注入
  W.addEventListener('hashchange', runAutoInject);  // SPA hash 路由切换后补一次
  setTimeout(runAutoInject, 2500);                  // 组件懒渲染兜底

  loop();
})();

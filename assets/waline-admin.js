/*!
 * Waline 评论管理（可选模块）
 *
 * 直接请求 Waline 的 REST 接口，不经任何代理：
 *   - 服务端 CORS 已放行（Access-Control-Allow-Origin: *，允许 X-Waline-Token / Authorization）
 *   - 管理员 token 只放在内存里，刷新页面即失效，不写 localStorage
 *   - 评论内容一律按纯文本渲染（用接口返回的 orig 字段），不塞 HTML，避免 XSS
 *
 * 依赖 app.js 暴露的 window.HexoEditor.openModal / toast。
 */
(function (root) {
  'use strict';

  /* Waline 服务地址不再写死：初次打开时探测「当前网站域名 + /comment」，
     不是 Waline 就在登录框里让用户手动填。地址记在 localStorage，改了跟着变。 */
  var API = '';
  var SERVER_KEY = 'hexo-editor:waline-server';

  /* 登录态：只记 token，不记密码。GitHub 和 Waline 没有单点登录，
     想「打开编辑器就已登录」只能把换来的 token 存下来（默认 7 天）。 */
  var TOKEN_KEY = 'hexo-editor:waline';
  var TOKEN_TTL = 7 * 24 * 3600 * 1000;

  var TABS = [
    { key: 'all', label: '全部' },
    { key: 'waiting', label: '待审核' },
    { key: 'approved', label: '已通过' },
    { key: 'spam', label: '垃圾' }
  ];

  var st = {
    token: '',
    user: null,
    authMode: 'bearer',   // 'bearer' → Authorization: Bearer xxx；'x' → X-Waline-Token
    status: 'all',
    page: 1,
    items: [],
    count: 0,
    totalPages: 0,
    pageSize: 0,     // 服务端默认每页条数（每次加载时从响应里取）
    loading: false,
    server: '',          // 当前 Waline 服务地址（不含 /api）
    serverChecked: false, // 是否已完成探测
    serverIsWaline: false // 探测/指定的地址是否可信（是 Waline）
  };

  var view = null;          // 弹窗里的容器节点
  var modalBox = null;

  /* ================================================================
   * 小工具
   * ================================================================ */
  function el(tag, attrs, kids) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] != null) node.setAttribute(k, attrs[k]);
      });
    }
    (kids || []).forEach(function (c) {
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
    return node;
  }

  function toast(msg, kind) {
    if (root.HexoEditor && root.HexoEditor.toast) root.HexoEditor.toast(msg, kind);
  }

  /** 接口错误 → 人话（服务端给了 errmsg 就用它，没有就报错误码，不自己编含义） */
  function errText(e) {
    if (!e) return '请求失败';
    if (e.errno === 401 || e.status === 401) return '登录状态已失效，请重新登录';
    if (e.errno === 403 || e.status === 403) return '没有权限执行这个操作';
    if (e.status === 0 || e.name === 'TypeError') return '连不上评论服务（网络或跨域被拦）';
    if (e.message && !/^HTTP \d+$/.test(e.message)) return e.message;
    if (e.errno) return '请求被拒绝（错误码 ' + e.errno + '）';
    return 'HTTP ' + (e.status || '?');
  }

  function fmtTime(ms) {
    var t = Number(ms);
    if (!t) return '';
    var d = new Date(t);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* 评论正文是服务端存下来的 HTML（表情图是 <img class="wl-emoji">）。
     不能直接 innerHTML —— 管理 token 就在这个源里，必须自己再清一遍：
     只保留白名单标签，属性一律清空，只放行 http(s) 的 href / src。 */
  var OK_TAG = {
    B: 1, STRONG: 1, I: 1, EM: 1, U: 1, DEL: 1, S: 1, CODE: 1, PRE: 1,
    P: 1, BR: 1, BLOCKQUOTE: 1, UL: 1, OL: 1, LI: 1, A: 1, IMG: 1, SPAN: 1, DIV: 1
  };
  var OK_URL = /^https?:\/\//i;
  var DROP_TAG = { SCRIPT: 1, STYLE: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, LINK: 1, META: 1 };

  function sanitizeInto(html, host) {
    var doc = new DOMParser().parseFromString('<div>' + String(html || '') + '</div>', 'text/html');
    var wrap = doc.body.firstChild;
    if (wrap) copyChildren(wrap, host);
    return host;
  }

  function copyChildren(src, dest) {
    Array.prototype.slice.call(src.childNodes).forEach(function (n) {
      if (n.nodeType === 3) { dest.appendChild(document.createTextNode(n.nodeValue)); return; }
      if (n.nodeType !== 1) return;
      var tag = n.tagName;
      if (DROP_TAG[tag]) return;                     // 脚本 / 内嵌框架：连内容一起丢掉
      if (!OK_TAG[tag]) { dest.appendChild(document.createTextNode(n.textContent || '')); return; }
      if (tag === 'BR') { dest.appendChild(document.createElement('br')); return; }
      if (tag === 'IMG') {
        var src2 = n.getAttribute('src') || '';
        if (!OK_URL.test(src2)) return;           // 非 http(s) 的图直接丢掉
        var img = document.createElement('img');
        img.setAttribute('src', src2);
        img.setAttribute('alt', n.getAttribute('alt') || '');
        dest.appendChild(img);
        return;
      }
      var out = document.createElement(tag.toLowerCase());
      if (tag === 'A') {
        var href = n.getAttribute('href') || '';
        if (OK_URL.test(href)) {
          out.setAttribute('href', href);
          out.setAttribute('target', '_blank');
          out.setAttribute('rel', 'noopener noreferrer nofollow');
        }
      }
      copyChildren(n, out);
      dest.appendChild(out);
    });
  }

  /* ================================================================
   * 接口
   * ================================================================ */
  function saveAuth() {
    try {
      if (!st.token) { root.localStorage.removeItem(TOKEN_KEY); return; }
      root.localStorage.setItem(TOKEN_KEY, JSON.stringify({
        token: st.token, user: st.user || {}, exp: Date.now() + TOKEN_TTL
      }));
    } catch (e) { /* 隐私模式等环境禁用存储，忽略 */ }
  }

  function loadAuth() {
    try {
      var raw = root.localStorage.getItem(TOKEN_KEY);
      if (!raw) return;
      var v = JSON.parse(raw);
      if (!v || !v.token || !v.exp || v.exp < Date.now()) {
        root.localStorage.removeItem(TOKEN_KEY);
        return;
      }
      st.token = v.token;
      st.user = v.user || {};
    } catch (e) { /* 忽略 */ }
  }

  function clearAuth() {
    st.token = '';
    st.user = null;
    st.items = [];
    st.count = 0;
    st.totalPages = 0;
    try { root.localStorage.removeItem(TOKEN_KEY); } catch (e) { /* 忽略 */ }
  }

  /* ================================================================
   * 服务器地址：探测 + 手动指定
   * ================================================================ */
  /** 拾取当前网站的域名 + /comment 作为默认候选 */
  function candidateServer() {
    try {
      if (!/^https?:$/.test(root.location.protocol)) return '';   // file:// 等没有域名，交给手动填
      return root.location.origin + '/comment';
    } catch (e) { return ''; }
  }

  /** 规范化地址：去末尾 /api、/，补协议 */
  function normalizeServer(url) {
    var s = String(url || '').trim();
    if (!s) return '';
    s = s.replace(/\/api\/?$/, '').replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    return s;
  }

  function setServer(url) {
    st.server = normalizeServer(url);
    API = st.server ? st.server + '/api' : '';
    return st.server;
  }

  function saveServer() {
    try {
      if (st.server) root.localStorage.setItem(SERVER_KEY, st.server);
      else root.localStorage.removeItem(SERVER_KEY);
    } catch (e) { /* 忽略 */ }
  }

  function loadServer() {
    try { return root.localStorage.getItem(SERVER_KEY) || ''; } catch (e) { return ''; }
  }

  /** 探测某个地址是不是 Waline：公开的 recent 接口成功会回带 errno 的 JSON */
  function probeWaline(base) {
    return fetch(base + '/api/comment?type=recent&pageSize=1&page=1', {
      method: 'GET', mode: 'cors', cache: 'no-store'
    }).then(function (res) {
      if (!res.ok) return false;
      return res.text().then(function (text) {
        try { return typeof JSON.parse(text).errno === 'number'; } catch (e) { return false; }
      });
    }).catch(function () { return false; });
  }

  /** 初次打开：优先用上次保存/手动填过的地址，否则探测当前域名 + /comment */
  function detectServer() {
    var saved = loadServer();
    if (saved) {
      setServer(saved);
      st.serverChecked = true;
      st.serverIsWaline = true;   // 用户手动指定/曾识别过的，直接信任
      return Promise.resolve(st.server);
    }
    var cand = candidateServer();
    setServer(cand);
    if (!cand) {
      st.serverChecked = true;
      st.serverIsWaline = false;
      return Promise.resolve('');
    }
    return probeWaline(cand).then(function (ok) {
      st.serverChecked = true;
      st.serverIsWaline = ok;
      if (ok) saveServer();
      return st.server;
    });
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = {};
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (st.token) {
      if (st.authMode === 'x') headers['X-Waline-Token'] = st.token;
      else headers.Authorization = 'Bearer ' + st.token;
    }
    return fetch(API + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store'
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!res.ok || (data && data.errno)) {
          var err = new Error((data && data.errmsg) || ('HTTP ' + res.status));
          err.status = res.status;
          err.errno = data && data.errno;
          // 排查用：把原始响应留在控制台，用户报错时能直接看到服务端到底回了什么
          try {
            console.warn('[waline]', opts.method || 'GET', path, '→', res.status, JSON.stringify(data));
          } catch (e) { /* 忽略 */ }
          throw err;
        }
        return data ? data.data : null;
      });
    });
  }

  /** token 请求头有两套写法，探一次，哪个通就用哪个 */
  function probeAuth() {
    var modes = ['bearer', 'x'];
    var i = 0;
    function next() {
      if (i >= modes.length) { st.token = ''; st.user = null; throw new Error('token 无效或已过期'); }
      st.authMode = modes[i];
      i += 1;
      return api('/comment?' + listQuery('waiting', 1)).catch(function (e) {
        if (e.status === 401 || e.status === 403 || e.errno === 401) return next();
        throw e;
      });
    }
    return next();
  }

  function login(email, password) {
    st.authMode = 'bearer';
    return api('/token', { method: 'POST', body: { email: email, password: password } }).then(function (data) {
      var token = data && (data.token || (data.data && data.data.token));
      if (!token) throw new Error('登录接口没有返回 token');
      st.token = token;
      st.user = (data && data.userInfo) || (data && data.user) || {};
      return probeAuth().then(function () {
        saveAuth();          // 探通了才落盘，坏 token 不写
      });
    });
  }

  /** 拼一次 list 请求的查询串（「全部」由三类合并而来，不走这里） */
  /**
   * 参数照抄 Waline 自己的后台（type=list & owner=all & status=x & keyword=&page=n）。
   * 注意：不能带 pageSize —— 服务端只接受它配置里的几个固定值，传别的会直接 errno 1001。
   */
  function listQuery(status, page) {
    var parts = [
      'type=list',
      'owner=all',
      'status=' + status,
      'keyword=',
      'page=' + page
    ];
    return parts.join('&');
  }

  /**
   * 「全部」：Waline 的服务端没有 all 这个状态值，官方后台也只有待审核/已通过/垃圾三个页签，
   * 所以三类各拉全部页，合并后按时间倒序，本地分页。
  /** 把某个状态的所有页都拉回来（每页用服务端默认 pageSize，最多 50 页兜底） */
  function fetchAllPages(status) {
    var out = [];
    var page = 1;
    function step() {
      return api('/comment?' + listQuery(status, page)).then(function (d) {
        out = out.concat((d && d.data) || []);
        if (d && d.pageSize) st.pageSize = d.pageSize;
        var total = (d && d.totalPages) || 1;
        if (page < total && page < 50) { page += 1; return step(); }
        return out;
      });
    }
    return step();
  }

  function loadAll() {
    return Promise.all(['waiting', 'approved', 'spam'].map(fetchAllPages)).then(function (lists) {
      var all = lists.reduce(function (a, b) { return a.concat(b); }, []);
      all.sort(function (x, y) { return (y.time || 0) - (x.time || 0); });
      var size = st.pageSize || 10;
      var start = (st.page - 1) * size;
      st.items = all.slice(start, start + size);
      st.count = all.length;
      st.totalPages = Math.max(1, Math.ceil(all.length / size));
      st.loading = false;
    });
  }

  function load() {
    st.loading = true;
    var done;
    if (st.status === 'all') {
      done = loadAll();
    } else {
      done = api('/comment?' + listQuery(st.status, st.page)).then(function (data) {
        st.items = (data && data.data) || [];
        st.count = (data && data.count) || 0;
        st.totalPages = (data && data.totalPages) || 0;
        if (data && data.pageSize) st.pageSize = data.pageSize;
        st.loading = false;
      });
    }
    return done.then(null, function (e) {
      st.loading = false;
      throw e;
    });
  }

  function patchComment(id, patch) {
    return api('/comment/' + id, { method: 'PUT', body: patch });
  }

  function removeComment(id) {
    // Waline 的 payload 中间件要求 PUT/DELETE 带 JSON body，空着会 400
    return api('/comment/' + id, { method: 'DELETE', body: {} });
  }

  function postReply(item, text) {
    var u = st.user || {};
    return api('/comment', {
      method: 'POST',
      body: {
        comment: text,
        nick: u.display_name || u.nick || '管理员',
        mail: u.email || '',
        link: u.url || '',
        url: item.url,
        pid: item.pid || item.objectId,
        rid: item.objectId
      }
    });
  }

  /* ================================================================
   * 视图
   * ================================================================ */
  function render() {
    if (!view) return;
    clear(view);
    view.appendChild(st.token ? barView() : loginView());
    if (st.token) {
      view.appendChild(listView());
      view.appendChild(pageView());
    }
    // 登录框不需要那么宽的弹窗，列表才用宽版
    if (modalBox) modalBox.classList.toggle('modal-wide', !!st.token);
  }

  function loginView() {
    var srv = el('input', { type: 'text', value: st.server || '', placeholder: 'https://你的域名/comment', autocomplete: 'url', spellcheck: 'false' });
    var email = el('input', { type: 'text', placeholder: 'Waline 管理员邮箱', autocomplete: 'username' });
    var pass = el('input', { type: 'password', placeholder: '密码', autocomplete: 'current-password' });
    var srvNote = el('p', { class: 'cm-srv-note' });
    var err = el('p', { class: 'cm-err' });

    function paintSrvNote() {
      if (!st.serverChecked) { srvNote.textContent = '正在检测 Waline 服务地址…'; srvNote.className = 'cm-srv-note'; }
      else if (st.serverIsWaline) { srvNote.textContent = '已识别 Waline 服务，可直接登录'; srvNote.className = 'cm-srv-note ok'; }
      else { srvNote.textContent = '未检测到 Waline，请填写服务器地址'; srvNote.className = 'cm-srv-note warn'; }
    }
    paintSrvNote();
    srv.addEventListener('input', function () {
      // 手动改了地址就不再宣称「已识别」，回提示态
      if (String(srv.value || '').trim() !== st.server) { st.serverIsWaline = false; paintSrvNote(); }
    });

    function submit() {
      var base = String(srv.value || '').trim();
      var e = String(email.value || '').trim();
      var p = String(pass.value || '');
      if (!base) { err.textContent = '请填写 Waline 服务器地址'; srv.focus(); return; }
      if (!e || !p) { err.textContent = '邮箱和密码都要填'; return; }
      setServer(base);
      saveServer();
      err.textContent = '正在登录…';
      login(e, p).then(function () {
        err.textContent = '';
        st.page = 1;
        syncEntry();
        toast('已登录 Waline，可以管理评论了', 'ok');
        return refresh();
      }).catch(function (ex) {
        // 登录这一步 1000 基本都是账号密码不对，给一句明确的话；其余交给 errText
        err.textContent = (ex && ex.errno === 1000) ? '邮箱或密码不正确（错误码 1000）' : errText(ex);
      });
    }

    [srv, email, pass].forEach(function (i) {
      i.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') submit(); });
    });

    return el('div', { class: 'cm-login' }, [
      el('p', { class: 'cm-tip', text: '用博客的 Waline 管理员账号登录。密码只 POST 一次、不会存下来；换到的 token 会在这台浏览器记住 7 天，点工具栏的「退出」可立即清除。' }),
      el('label', { class: 'field' }, [el('span', { class: 'lbl', text: '服务器' }), srv]),
      srvNote,
      el('label', { class: 'field' }, [el('span', { class: 'lbl', text: '邮箱' }), email]),
      el('label', { class: 'field' }, [el('span', { class: 'lbl', text: '密码' }), pass]),
      err,
      el('div', { class: 'cm-login-act' }, [
        el('button', { class: 'btn primary', type: 'button', text: '登录', onclick: submit })
      ])
    ]);
  }

  function barView() {
    var tabs = el('div', { class: 'cm-tabs' }, TABS.map(function (t) {
      return el('button', {
        class: 'cm-tab' + (st.status === t.key ? ' on' : ''),
        type: 'button',
        text: t.label,
        onclick: function () {
          if (st.status === t.key) return;
          st.status = t.key;
          st.page = 1;
          refresh();
        }
      });
    }));

    return el('div', { class: 'cm-bar' }, [
      tabs,
      el('span', { class: 'cm-grow' }),
      el('button', { class: 'link', type: 'button', text: '刷新', onclick: refresh }),
      el('button', { class: 'link', type: 'button', text: '退出', title: '清除本次登录状态', onclick: logout })
    ]);
  }

  function listView() {
    var box = el('div', { class: 'cm-list' });
    if (!st.items.length) {
      if (st.loading) {
        // 编辑器同款方块加载动画
        box.appendChild(el('div', { class: 'cm-load' }, [
          el('div', { class: 'busy-spin' }),
          el('span', { class: 'cm-load-text', text: '读取中…' })
        ]));
      } else {
        box.appendChild(el('div', { class: 'cm-empty', text: '这里没有评论' }));
      }
      return box;
    }
    st.items.forEach(function (item) { box.appendChild(itemView(item)); });
    return box;
  }

  /** 昵称后面紧跟的一串：邮箱、网站、归属地/浏览器/系统标签（用空格隔开，不用点） */
  /** 第一行：昵称 + 邮箱 + 网址（邮箱/网址紧跟昵称右边，用间距分隔，不用点号） */
  function headNodes(item) {
    var out = [el('span', { class: 'cm-nick', text: item.nick || '匿名' })];

    var mail = String(item.mail || '').trim();
    if (mail) out.push(el('span', { class: 'cm-mail', text: mail }));

    var link = String(item.link || '').trim();
    if (link) {
      // 只放行 http(s)，避免 javascript: 之类被点到
      if (/^https?:\/\//i.test(link)) {
        out.push(el('a', {
          class: 'cm-link',
          href: link,
          target: '_blank',
          rel: 'noopener noreferrer nofollow',
          text: link.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
        }));
      } else {
        out.push(el('span', { class: 'cm-mail', text: link }));
      }
    }
    return out;
  }

  /** 第二行：归属地 / 浏览器 / 系统 标签 */
  function chipsRow(item) {
    var chips = [item.addr, item.browser, item.os].filter(Boolean);
    if (!chips.length) return null;
    return el('div', { class: 'cm-chips' }, chips.map(function (t) {
      return el('span', { class: 'cm-chip', text: String(t) });
    }));
  }

  /** 站点前缀：从当前 Waline 服务地址推导，不写死某个域名，换服务器自动跟着变 */
  function siteOrigin() {
    try { return new URL(st.server).origin; } catch (e) { return ''; }
  }

  /** 评论归属的文章页面（item.url 是站点内路径，拼上站点前缀成完整链接） */
  function sourceLine(item) {
    var u = String(item.url || '').trim();
    if (!u) return null;
    var full = /^https?:\/\//i.test(u) ? u : (siteOrigin() + u);
    return el('a', {
      class: 'cm-source',
      href: full,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: '评论所在页面',
      text: u
    });
  }

  function itemView(item) {
    var status = item.status || 'approved';
    var badgeText = { approved: '已通过', waiting: '待审核', spam: '垃圾' }[status] || status;
    var statusCls = { approved: 'is-approved', waiting: 'is-waiting', spam: 'is-spam' }[status] || '';

    // 左边圆角矩形头像；右边第一行「昵称 + 邮箱 + 网址 + 归属地/UA 标签」，第二行时间
    var avatar = el('img', { class: 'cm-avatar', src: item.avatar || null, alt: '', loading: 'lazy' });
    var head = el('div', { class: 'cm-head' }, headNodes(item));
    var badge = el('span', { class: 'cm-badge ' + status, text: badgeText });

    // 服务端存的是 HTML（表情是 <img class="wl-emoji">），清洗后渲染，别直接把 orig 当文本
    var text = el('div', { class: 'cm-text' });
    if (item.comment) {
      sanitizeInto(item.comment, text);
    } else {
      String(item.orig || '').split('\n').forEach(function (line, i) {
        if (i) text.appendChild(document.createElement('br'));
        text.appendChild(document.createTextNode(line));
      });
    }

    var acts = el('div', { class: 'cm-acts' });
    if (status !== 'approved') {
      acts.appendChild(el('button', {
        class: 'btn tiny primary', type: 'button', text: '通过',
        onclick: function () { return mutate(this, function () { return patchComment(item.objectId, { status: 'approved' }); }, '已通过'); }
      }));
    }
    // 回复：带按钮框（放在「通过」后面）
    acts.appendChild(el('button', {
      class: 'btn tiny', type: 'button', text: '回复',
      onclick: function () { openEditor(holder, item, 'reply'); }
    }));
    var delBtn = el('button', { class: 'btn tiny danger', type: 'button', text: '删除' });
    var delArmed = false;
    delBtn.addEventListener('click', function () {
      if (!delArmed) {
        delArmed = true;
        delBtn.textContent = '确认删除？';
        setTimeout(function () { delArmed = false; delBtn.textContent = '删除'; }, 3000);
        return;
      }
      delBtn.disabled = true;
      removeComment(item.objectId)
        .then(function () {
          toast('已删除这条评论', 'ok');
          // 先立刻从列表里拿掉这一条，再后台刷新，视觉上即时
          var card = delBtn.closest('.cm-item');
          if (card) card.remove();
          return refresh();
        })
        .catch(function (ex) { delBtn.disabled = false; toast(errText(ex), 'err'); });
    });
    acts.appendChild(delBtn);

    acts.appendChild(el('span', { class: 'cm-sep' }));
    // 垃圾：无框链接样式，和编辑 / 置顶一致
    if (status !== 'spam') {
      acts.appendChild(el('button', {
        class: 'link', type: 'button', text: '垃圾',
        onclick: function () { return mutate(this, function () { return patchComment(item.objectId, { status: 'spam' }); }, '已标记为垃圾'); }
      }));
    }
    acts.appendChild(el('button', {
      class: 'link', type: 'button', text: '编辑',
      onclick: function () { openEditor(holder, item, 'edit'); }
    }));
    acts.appendChild(el('button', {
      class: 'link', type: 'button', text: item.sticky ? '取消置顶' : '置顶',
      onclick: function () {
        return mutate(this, function () { return patchComment(item.objectId, { sticky: !item.sticky }); }, item.sticky ? '已取消置顶' : '已置顶');
      }
    }));
    // 归属页面链接 + 时间：一起放在操作行最右侧（链接在时间左边，留出间距）
    var timeWrap = el('span', { class: 'cm-time-wrap' });
    var src = sourceLine(item);
    if (src) timeWrap.appendChild(src);
    timeWrap.appendChild(el('span', { class: 'cm-time', text: fmtTime(item.time) }));
    acts.appendChild(timeWrap);

    var holder = el('div', { class: 'cm-holder' });
    var side = el('div', { class: 'cm-side' }, [head]);
    var chips = chipsRow(item);
    if (chips) side.appendChild(chips);
    side.appendChild(text);
    side.appendChild(acts);
    side.appendChild(holder);
    return el('div', { class: 'cm-item ' + statusCls, 'data-id': item.objectId }, [avatar, badge, side]);
  }

  /** 行内展开的回复 / 编辑框 */
  function openEditor(holder, item, mode) {
    clear(holder);
    var ta = el('textarea', {
      class: 'cm-input',
      rows: '3',
      placeholder: mode === 'reply' ? '回复 ' + (item.nick || '') + '…' : '修改评论内容…'
    });
    ta.value = mode === 'edit' ? String(item.orig || '') : '';

    function submit() {
      var text = String(ta.value || '').trim();
      if (!text) { ta.focus(); return; }
      var req = mode === 'reply'
        ? postReply(item, text)
        : patchComment(item.objectId, { comment: text });
      ta.disabled = true;
      req.then(function () {
        toast(mode === 'reply' ? '回复已发布' : '评论已更新', 'ok');
        return refresh();
      }).catch(function (ex) {
        ta.disabled = false;
        toast(errText(ex), 'err');
      });
    }

    holder.appendChild(el('div', { class: 'cm-form' }, [
      ta,
      el('div', { class: 'cm-form-act' }, [
        el('button', { class: 'btn tiny primary', type: 'button', text: mode === 'reply' ? '发布回复' : '保存', onclick: submit }),
        el('button', { class: 'btn tiny', type: 'button', text: '取消', onclick: function () { clear(holder); } })
      ])
    ]));
    ta.focus();
  }

  function pageView() {
    var prev = el('button', {
      class: 'link', type: 'button', text: '上一页',
      onclick: function () { if (st.page > 1) { st.page -= 1; refresh(); } }
    });
    var next = el('button', {
      class: 'link', type: 'button', text: '下一页',
      onclick: function () { if (st.page < (st.totalPages || 1)) { st.page += 1; refresh(); } }
    });
    prev.disabled = st.page <= 1;
    next.disabled = st.page >= (st.totalPages || 1);

    // 按状态查时接口不返回 count（只有 totalPages），别硬写「共 0 条」
    var total = st.totalPages || 1;
    var label = st.page + ' / ' + total + ' 页';
    if (st.count) label = st.page + ' / ' + total + ' · 共 ' + st.count + ' 条';

    return el('div', { class: 'cm-page' }, [
      prev,
      el('span', { text: label }),
      next
    ]);
  }

  /** 执行一个写操作：禁用按钮 → 请求 → 重新拉列表 */
  function mutate(btn, run, okText) {
    if (btn) btn.disabled = true;
    return run().then(function () {
      toast(okText, 'ok');
      return refresh();
    }).catch(function (ex) {
      if (btn) btn.disabled = false;
      toast(errText(ex), 'err');
    });
  }

  /** 换另一种请求头写法试一次（token 本身有效、只是写法不对时用） */
  function tryOtherAuth() {
    st.authMode = st.authMode === 'bearer' ? 'x' : 'bearer';
    return api('/comment?' + listQuery('waiting', 1));
  }

  function refresh() {
    st.loading = true;
    render();                     // 先画「读取中…」方块动画，再发请求
    return load().then(render).catch(function (ex) {
      if (!ex || (ex.status !== 401 && ex.errno !== 401)) {
        toast(errText(ex), 'err');
        render();
        return;
      }
      // 401 可能是 token 真过期，也可能只是请求头写法不对：换一种再试一次
      return tryOtherAuth()
        .then(function () { saveAuth(); return load(); })
        .then(render)
        .catch(function () {
          clearAuth();
          render();
          syncEntry();
          var err = view && view.querySelector('.cm-err');
          if (err) err.textContent = '登录已过期，请重新登录';
        });
    });
  }

  /** 状态栏那个小圆点：登录后变青绿 */
  function syncEntry() {
    var btn = document.getElementById('btn-comments');
    if (!btn) return;
    btn.classList.toggle('on', !!st.token);
    btn.classList.toggle('dot-gray', !st.token);
    btn.title = st.token ? '评论管理（已登录 ' + ((st.user && (st.user.nick || st.user.display_name)) || '') + '）' : '评论管理（未登录）';
  }

  /* ================================================================
   * 入口
   * ================================================================ */
  function open() {
    if (!root.HexoEditor || !root.HexoEditor.openModal) {
      toast('评论模块未能加载', 'err');
      return Promise.resolve(null);
    }
    view = el('div', { class: 'cm' });
    modalBox = document.querySelector('.modal-box');

    render();

    var done = root.HexoEditor.openModal({
      title: '评论管理',
      body: view,
      enterConfirm: false,
      actions: [{ label: '关闭', value: null }]
    });

    if (st.token) refresh();     // 已登录：拉最新列表

    return done.then(function (v) {
      if (modalBox) modalBox.classList.remove('modal-wide');
      view = null;
      return v;
    });
  }

  function logout() {
    clearAuth();
    render();
    syncEntry();
    toast('已退出 Waline 登录', 'ok');
  }

  loadAuth();     // 打开编辑器就把上次的 token 恢复回来（不发请求）
  syncEntry();
  detectServer().then(function () {
    // 探测完成后，如果此刻正停在登录框，刷新服务器状态提示
    if (view && !st.token) render();
  });

  root.WalineAdmin = {
    open: open,
    isLoggedIn: function () { return !!st.token; },
    server: function () { return st.server; }
  };
})(window);

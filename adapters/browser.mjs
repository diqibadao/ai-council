/*
 * 浏览器适配器：驱动 Orca 自带的浏览器标签页。
 *
 * 为什么不用 Playwright + 外部 Chrome：
 *   - Orca 面板没有网络访问，也拿不到别的窗口；
 *   - 外部 Chrome 要借同一个用户配置，反复启停会碰上 profile 锁，
 *     还会因为密码库参数变化让已有登录态失效；
 *   - Orca 内嵌浏览器本身就有完整的自动化命令，登录态存在它自己的持久分区里。
 *
 * 所以这里只做一件事：调用 ORCA 的命令行，在标签页里填字、回车、读回复。
 *
 * 明确不做的事：
 *   - 不调用 `cookie get`，不读取、不导出、不打印任何 Cookie 或 token；
 *   - 不伪造 UA、不绕过人机验证；遇到验证就报 blocked 交给人处理。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, mkdir, copyFile } from 'node:fs/promises';
import { join, dirname, win32 } from 'node:path';
import C from '../council.js';

export const SITES = ['chatgpt', 'gemini', 'doubao'];

export const PROBE_QUESTION = '用一句中文说明：为什么水在 4°C 密度最大';

export function siteConfigPath(root, site) {
  return join(root, 'selectors', site + '.json');
}

export async function loadSiteConfig(root, site) {
  const raw = await readFile(siteConfigPath(root, site), 'utf8');
  const cfg = JSON.parse(raw);
  return Object.assign({ id: site, settleMs: 2500, timeoutMs: 180000 }, cfg);
}

export async function loadAllSiteConfigs(root) {
  const out = {};
  for (const site of SITES) out[site] = await loadSiteConfig(root, site);
  return out;
}

export function resolveCli(env = process.env, platform = process.platform) {
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND;
  // Windows 下工作目录可能是 Orca 安装目录，直接查找 orca 会先命中桌面程序。
  if (platform === 'win32' && env.ORCA_APP_RESOURCES_PATH) {
    return win32.join(env.ORCA_APP_RESOURCES_PATH, 'bin', 'orca.exe');
  }
  return 'orca';
}

/* ---------------- 命令行调用 ---------------- */

function errorFromEnvelope(data, fallback) {
  const err = data && data.error ? data.error : null;
  const message = (err && (err.message || err.code)) || fallback || 'Orca CLI 调用失败';
  return Object.assign(new Error(message), {
    code: (err && err.code) || 'CLI_ERROR',
    data: err && err.data
  });
}

export function createCliRunner(options = {}) {
  const cli = options.cli || resolveCli();
  const timeoutMs = options.timeoutMs || 60000;
  const exec = options.exec || promisify(execFile);

  return async function run(args, opts = {}) {
    const argv = args.concat('--json');
    let stdout;
    try {
      const out = await exec(cli, argv, {
        timeout: opts.timeoutMs || timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: opts.env || process.env
      });
      stdout = out.stdout;
    } catch (err) {
      // CLI 把结构化错误写在 stdout 里，退出码非 0；先尝试解析
      const raw = err && (err.stdout || '');
      if (raw) {
        try {
          const data = JSON.parse(raw);
          if (data && data.ok === false) throw errorFromEnvelope(data, err.message);
        } catch (parseErr) {
          if (parseErr && parseErr.code && parseErr.code !== 'CLI_ERROR') throw parseErr;
        }
      }
      const wrapped = Object.assign(
        new Error('Orca CLI 执行失败：' + String((err && err.message) || err).split('\n')[0].slice(0, 200)),
        { code: (err && err.code) === 'ENOENT' ? 'NO_CLI' : 'CLI_SPAWN_FAILED' }
      );
      throw wrapped;
    }
    let data;
    try {
      data = JSON.parse(stdout);
    } catch {
      throw Object.assign(new Error('Orca CLI 返回了非 JSON 输出（可能版本不匹配）'), { code: 'CLI_BAD_OUTPUT' });
    }
    if (data && data.ok === false) throw errorFromEnvelope(data);
    return data && data.result !== undefined ? data.result : data;
  };
}

/* ---------------- 页面脚本 ---------------- */

/*
 * 一段通用脚本：把配置里的选择器翻译成页面状态。
 *
 * 选择器支持两种写法：
 *   - 纯 CSS，例如 [data-testid='to_login_button']
 *   - 文字标记，例如 text=登录 或 button:has-text('登录')
 *     （querySelector 本身不支持按文字选，这里自己做一次短文本匹配，
 *       只认可见、文字不超过 40 字的元素，避免匹配到整块容器）
 *
 * 判断顺序固定为 blocked → loggedOut → loggedIn：
 * 未登录页面上常常也有输入框，只有先确认「登录入口在」才不会把未登录误判成已登录。
 */
export function pageScript(cfg) {
  const spec = JSON.stringify({
    input: cfg.input || [],
    send: cfg.send || [],
    answer: cfg.answer || [],
    answerImage: cfg.answerImage || ['img'],
    answerVideo: cfg.answerVideo || ['video'],
    answerIgnore: cfg.answerIgnore || [],
    minImage: cfg.minImage == null ? 120 : cfg.minImage,
    busy: cfg.busy || [],
    blocked: (cfg.login && cfg.login.blocked) || [],
    loggedOut: (cfg.login && cfg.login.loggedOut) || [],
    loggedIn: (cfg.login && cfg.login.loggedIn) || [],
    stripPrefix: cfg.stripPrefix || []
  });
  return `(() => {
  const c = ${spec};
  const isVisible = el => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  };
  const textNeedle = s => {
    if (s.startsWith('text=')) return s.slice(5);
    const m = /:has-text\\(['"]([^'"]+)['"]\\)/.exec(s);
    return m ? m[1] : '';
  };
  const baseOf = s => s.replace(/:has-text\\([^)]*\\)/, '') || '*';
  const matches = s => {
    const needle = textNeedle(s);
    if (needle) {
      const base = baseOf(s) === '*' ? 'button,a,[role=button],[role=link],span,div' : baseOf(s);
      try {
        return Array.from(document.querySelectorAll(base)).some(el => {
          const txt = (el.innerText || '').trim();
          return txt && txt.length <= 40 && txt.includes(needle) && isVisible(el);
        });
      } catch (e) { return false; }
    }
    // 同一选择器可能匹配多个节点（例如侧栏里还有一份隐藏的账号入口），
    // 只要有一个可见就算命中；只看第一个节点会把「已登录」误判成缺失。
    try { return Array.from(document.querySelectorAll(s)).some(isVisible); } catch (e) { return false; }
  };
  const anyOf = list => (list || []).some(matches);
  const firstVisible = list => (list || []).find(s => matches(s)) || '';
  const stripPrefixes = t => {
    let out = String(t == null ? '' : t).trim();
    for (const pre of c.stripPrefix || []) {
      if (out.startsWith(pre)) out = out.slice(pre.length).trim();
    }
    return out;
  };
  // 从回复节点里提取正文：跳过按钮/图标/隐藏的读屏标题，避免把「编辑」「ChatGPT 说：」当成回复
  const skipTags = { BUTTON: 1, SVG: 1, SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1 };
  const blockTag = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TR|UL)$/;
  const ignored = el => (c.answerIgnore || []).some(s => { try { return el.matches && el.matches(s); } catch (e) { return false; } });
  const extractText = el => {
    if (!el) return '';
    // 测试或简化 DOM 里没有子节点，退回 innerText
    if (typeof el.querySelectorAll !== 'function' || !el.childNodes) return stripPrefixes(el.innerText || '');
    const parts = [];
    const walk = n => {
      if (!n) return;
      if (n.nodeType === 3) {
        if (n.nodeValue) parts.push(n.nodeValue);
        return;
      }
      if (n.nodeType !== 1) return;
      if (skipTags[n.tagName]) return;
      if (n.getAttribute && n.getAttribute('aria-hidden') === 'true') return;
      if (n.classList && n.classList.contains('sr-only')) return;
      if (ignored(n)) return;
      try {
        const st = getComputedStyle(n);
        if (st.display === 'none' || st.visibility === 'hidden') return;
      } catch (e) {}
      if (n.tagName === 'BR') { parts.push('\\n'); return; }
      const block = blockTag.test(n.tagName || '');
      if (block) parts.push('\\n');
      for (const child of n.childNodes) walk(child);
      if (block) parts.push('\\n');
    };
    walk(el);
    const text = parts.join('')
      .replace(/\\r/g, '')
      .split('\\n')
      .map(line => line.replace(/[ \\t]+/g, ' ').trim())
      .join('\\n')
      .replace(/\\n{3,}/g, '\\n\\n')
      .trim();
    return stripPrefixes(text);
  };
  const imgShown = img => {
    const r = img.getBoundingClientRect();
    if (!r || r.width < 1 || r.height < 1) return false;
    try {
      const st = getComputedStyle(img);
      return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
    } catch (e) { return true; }
  };
  const extractImages = el => {
    if (!el || typeof el.querySelectorAll !== 'function') return [];
    const out = [];
    const seen = new Set();
    const seenSrc = new Set();
    for (const s of c.answerImage || []) {
      let nodes = [];
      try { nodes = Array.from(el.querySelectorAll(s)); } catch (e) {}
      for (const img of nodes) {
        if (seen.has(img)) continue;
        seen.add(img);
        const src = String(img.currentSrc || img.src || '');
        if (!src) continue;
        // 跳过占位 SVG（豆包等站点的懒加载占位）与同一张图片的重复节点
        if (/^data:image\\/svg\\+xml/i.test(src)) continue;
        // 视频播放器的封面图不是独立生成的图片（豆包封面在 block-video 里，播放器在右侧画布）
        if (img.closest && img.closest('.xgplayer, [class*="video-player"], [class*="block-video"]')) continue;
        if (!imgShown(img)) continue;
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        if (Math.min(w, h) < c.minImage) continue;
        if (seenSrc.has(src)) continue;
        seenSrc.add(src);
        out.push({ src, alt: img.alt || '', w, h, loaded: !!(img.complete && w > 0) });
        if (out.length >= 8) return out;
      }
    }
    return out;
  };
  const extractVideos = el => {
    if (!el || typeof el.querySelectorAll !== 'function') return [];
    const out = [];
    const seen = new Set();
    for (const s of c.answerVideo || []) {
      let nodes = [];
      try { nodes = Array.from(el.querySelectorAll(s)); } catch (e) {}
      for (const v of nodes) {
        if (seen.has(v)) continue;
        seen.add(v);
        const src = String(v.currentSrc || v.src || (v.querySelector && v.querySelector('source') ? v.querySelector('source').src : '') || '');
        if (!src) continue;
        const r = v.getBoundingClientRect();
        if (!r || r.width < 1 || r.height < 1) continue;
        const w = v.videoWidth || Math.round(r.width);
        const h = v.videoHeight || Math.round(r.height);
        out.push({
          src,
          poster: String(v.poster || ''),
          w,
          h,
          loaded: !!(v.readyState >= 1 || v.videoWidth || r.width > 0)
        });
        if (out.length >= 4) return out;
      }
    }
    // 豆包的视频卡片先只渲染封面，点播放才在画布面板里挂 <video>；先记一个懒加载标记
    if (!out.length) {
      let cards = [];
      try { cards = Array.from(el.querySelectorAll('[class*="block-video"], [class*="video-player-wrapper"]')); } catch (e) {}
      for (const card of cards) {
        const r = card.getBoundingClientRect();
        if (!r || r.width < 1 || r.height < 1) continue;
        const cover = card.querySelector && card.querySelector('img');
        out.push({ src: '', poster: String((cover && (cover.currentSrc || cover.src)) || ''), w: 0, h: 0, loaded: true, lazy: true });
        break;
      }
    }
    return out;
  };
  const HTML_START = /^\\s*(?:<!doctype\\s+html|<html[\\s>]|<svg[\\s>])/i;
  const looksHtml = s => {
    const t = String(s || '').trim();
    if (!t) return false;
    if (HTML_START.test(t)) return true;
    return /<html[\\s>]/i.test(t) && /<\\/html>/i.test(t);
  };
  const titleOf = s => {
    const m = /<title[^>]*>([\\s\\S]*?)<\\/title>/i.exec(String(s || ''));
    return m ? m[1].replace(/\\s+/g, ' ').trim().slice(0, 100) : '';
  };
  const extractPreviews = el => {
    if (!el || typeof el.querySelectorAll !== 'function') return [];
    const out = [];
    let ips = [];
    try { ips = Array.from(el.querySelectorAll('inline-preview')); } catch (e) {}
    for (const ip of ips) {
      let title = '';
      try {
        const lines = String(ip.innerText || '').split('\\n').map(x => x.trim()).filter(Boolean);
        title = lines.find(x => !/^(代码|预览|导出|Code|Preview)$/i.test(x) && !/^[<{}]/.test(x) && x.length <= 80) || '';
      } catch (e) {}
      out.push({ kind: 'html', title: title.slice(0, 100) });
      if (out.length >= 3) return out;
    }
    let pres = [];
    try { pres = Array.from(el.querySelectorAll('pre')); } catch (e) {}
    for (const pre of pres) {
      if (pre.closest && pre.closest('inline-preview')) continue;
      const text = String(pre.textContent || '');
      if (text.length < 60 || text.length > 600000) continue;
      if (!looksHtml(text)) continue;
      out.push({ kind: 'html', title: titleOf(text) });
      if (out.length >= 3) return out;
    }
    let frames = [];
    try { frames = Array.from(el.querySelectorAll('iframe')); } catch (e) {}
    for (const fr of frames) {
      const doc = fr.getAttribute && fr.getAttribute('srcdoc');
      if (doc && looksHtml(doc)) {
        out.push({ kind: 'html', title: titleOf(doc) });
        if (out.length >= 3) return out;
      }
    }
    return out;
  };
  // 所有回复节点按文档顺序收集，去掉被别的命中节点包含的（只留外层，避免同一回复出现两次）
  const answerEls = [];
  for (const s of c.answer || []) {
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(s)); } catch (e) {}
    for (const n of nodes) {
      if (!answerEls.includes(n) && isVisible(n)) answerEls.push(n);
    }
  }
  try {
    answerEls.sort((a, b) => {
      if (a === b) return 0;
      if (!a.compareDocumentPosition) return 0;
      return a.compareDocumentPosition(b) & 4 ? -1 : 1;
    });
  } catch (e) {}
  const topEls = [];
  for (const n of answerEls) {
    if (!topEls.some(k => k.contains(n))) topEls.push(n);
  }
  try {
    for (const old of Array.from(document.querySelectorAll('[data-council-pick]'))) old.removeAttribute('data-council-pick');
  } catch (e) {}
  const blocks = [];
  let lastBlockNode = null;
  for (const n of topEls) {
    const block = {
      text: extractText(n),
      images: extractImages(n),
      videos: extractVideos(n),
      previews: extractPreviews(n)
    };
    if (block.text || block.images.length || block.videos.length || block.previews.length) {
      blocks.push(block);
      lastBlockNode = n;
    }
  }
  if (lastBlockNode) {
    try { lastBlockNode.setAttribute('data-council-pick', '1'); } catch (e) {}
  }
  const answers = blocks.map(b => b.text).filter(Boolean);
  return JSON.stringify({
    url: location.href,
    title: document.title,
    inputSel: firstVisible(c.input),
    sendSel: firstVisible(c.send),
    answers,
    blocks,
    busy: anyOf(c.busy),
    blocked: anyOf(c.blocked),
    loggedOut: anyOf(c.loggedOut),
    loggedIn: anyOf(c.loggedIn)
  });
})()`;
}

export function statusFromState(state) {
  if (!state) return 'selector-missing';
  if (state.blocked) return 'blocked';
  if (state.loggedOut) return 'not-logged-in';
  if (state.loggedIn) return 'logged-in';
  return 'selector-missing';
}

export function samePage(url, match) {
  if (!url || !match) return false;
  try {
    const a = new URL(url);
    const b = new URL(match);
    return a.origin === b.origin && a.pathname.startsWith(b.pathname.replace(/\/$/, '') || '/');
  } catch {
    return String(url).startsWith(String(match));
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* ---------------- 驱动 ---------------- */

export class OrcaBrowser {
  constructor(options = {}) {
    this.root = options.root;
    this.run = options.run || createCliRunner({ cli: options.cli, timeoutMs: options.cliTimeoutMs });
    this.log = options.log || (() => {});
    this.settleMs = options.settleMs;
    this.pollMs = options.pollMs;
    this.configs = options.configs || null;
    this.pages = new Map();
  }

  async configsFor(site) {
    if (!this.configs) this.configs = await loadAllSiteConfigs(this.root);
    return this.configs[site];
  }

  async tabs() {
    const result = await this.run(['tab', 'list']);
    return (result && result.tabs) || [];
  }

  async ensurePage(site, options = {}) {
    const cfg = await this.configsFor(site);
    const cached = this.pages.get(site);
    if (cached) return cached;
    const tabs = await this.tabs();
    const existing = tabs.find(t => samePage(t.url, cfg.match || cfg.url));
    if (existing) {
      this.pages.set(site, existing.browserPageId);
      return existing.browserPageId;
    }
    if (options.create === false) {
      throw Object.assign(new Error('还没有打开 ' + site + ' 的标签页'), { code: 'NO_TAB' });
    }
    const args = ['tab', 'create', '--url', cfg.url];
    if (options.focus) args.push('--focus');
    const created = await this.run(args);
    const id = created && created.browserPageId;
    if (!id) throw Object.assign(new Error('没能打开 Orca 标签页：' + site), { code: 'NO_TAB' });
    this.pages.set(site, id);
    return id;
  }

  /* 把标签页切到前台，否则用户看不到、也就没法在里面登录 */
  async reveal(site) {
    const page = await this.ensurePage(site);
    await this.run(['tab', 'switch', '--page', page, '--focus'], { timeoutMs: 30000 }).catch(err => {
      this.log('切到前台失败（不影响功能）：' + (err && err.message ? err.message : err));
    });
    return page;
  }

  /* tab 被关掉或换掉时，重开一次再重试 */
  async withPage(site, task, options = {}) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const page = await this.ensurePage(site, options);
      try {
        return await task(page);
      } catch (err) {
        lastError = err;
        const code = err && err.code;
        if (code === 'browser_tab_not_found' || code === 'browser_no_tab' || code === 'browser_stale_ref') {
          this.pages.delete(site);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  async evalJson(page, expression, timeoutMs = 45000) {
    const result = await this.run(['eval', '--page', page, '--expression', expression], { timeoutMs });
    let raw = result && result.result !== undefined ? result.result : result;
    for (let i = 0; i < 3 && typeof raw === 'string'; i += 1) {
      try {
        raw = JSON.parse(raw);
      } catch {
        break;
      }
    }
    return raw;
  }

  async stateOn(page, cfg) {
    const raw = await this.evalJson(page, pageScript(cfg), 45000);
    return raw && typeof raw === 'object' ? raw : null;
  }

  /* 在页面上下文里 fetch 并读成 data URL（blob: 地址只有页面里取得到） */
  async fetchViaPage(page, urls, timeoutMs = 90000) {
    if (!urls.length) return [];
    const script = `(async () => {
      const urls = ${JSON.stringify(urls)};
      const out = [];
      for (let i = 0; i < urls.length; i += 1) {
        const u = urls[i];
        try {
          const r = await fetch(u);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const b = await r.blob();
          const data = await new Promise((res, rej) => {
            const fr = new FileReader();
            fr.onload = () => res(fr.result);
            fr.onerror = () => rej(fr.error || new Error('读取失败'));
            fr.readAsDataURL(b);
          });
          out.push({ ok: true, data, type: b.type || '' });
        } catch (e) {
          out.push({ ok: false, error: String((e && e.message) || e) });
        }
      }
      return JSON.stringify(out);
    })()`;
    try {
      const parsed = await this.evalJson(page, script, timeoutMs);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      this.log('页面抓取失败：' + (err && err.message ? err.message : err));
      return urls.map(() => ({ ok: false, error: '页面抓取失败' }));
    }
  }

  /* 外链（例如豆包 CDN 的图片/视频）在 Node 侧直接下载，不受页面 CORS 限制 */
  async fetchUrlAsBase64(url, maxBytes) {
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(45000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const len = Number(res.headers.get('content-length') || 0);
    if (len && len > maxBytes) throw new Error('文件过大');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('文件过大');
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    return { type, data: buf.toString('base64') };
  }

  static sniffImageMime(dataBase64) {
    const head = String(dataBase64 || '').slice(0, 24);
    if (head.startsWith('iVBORw0KGgo')) return 'image/png';
    if (head.startsWith('/9j/')) return 'image/jpeg';
    if (head.startsWith('R0lGOD')) return 'image/gif';
    if (head.startsWith('UklGR')) return 'image/webp';
    return '';
  }

  static normalizeImageMime(declared, dataBase64) {
    let mime = String(declared || '').toLowerCase();
    if (mime === 'image/jpg') mime = 'image/jpeg';
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) mime = OrcaBrowser.sniffImageMime(dataBase64);
    return /^image\/(png|jpeg|webp|gif)$/.test(mime) ? mime : '';
  }

  static parseDataUrl(url) {
    const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(String(url || ''));
    if (!m) return null;
    if (!m[2]) return null;
    const mime = String(m[1] || '').toLowerCase();
    const data = m[3].replace(/\s+/g, '');
    return { mime, data };
  }

  /*
   * 把回复里的图片抓成 data URL。图片可能是 blob:（ChatGPT 生图）或外链，
   * 在页面上下文里 fetch 才能带上同源/登录态；抓不到就跳过，不让整条回复失败。
   */
  async captureImages(page, images) {
    const picked = (images || []).slice(0, 4);
    const out = [];
    const pageItems = [];
    for (const im of picked) {
      const src = String((im && im.src) || '');
      if (!src) continue;
      const alt = String((im && im.alt) || '');
      if (src.startsWith('data:')) {
        const pd = OrcaBrowser.parseDataUrl(src);
        if (!pd) continue;
        const mime = OrcaBrowser.normalizeImageMime(pd.mime, pd.data);
        if (!mime || !pd.data || pd.data.length > 11 * 1024 * 1024) continue;
        out.push({ mime, data: pd.data, alt });
        continue;
      }
      if (src.startsWith('blob:')) {
        pageItems.push({ src, alt });
        continue;
      }
      if (/^https?:/i.test(src)) {
        try {
          const got = await this.fetchUrlAsBase64(src, 8 * 1024 * 1024);
          const mime = OrcaBrowser.normalizeImageMime(got.type, got.data);
          if (mime && got.data.length <= 11 * 1024 * 1024) out.push({ mime, data: got.data, alt });
          continue;
        } catch (err) {
          this.log('外链图片下载失败，改用页面抓取：' + (err && err.message ? err.message : err));
        }
      }
      pageItems.push({ src, alt });
    }
    if (pageItems.length) {
      try {
        const fetched = await this.fetchViaPage(page, pageItems.map(x => x.src), 90000);
        const failed = [];
        fetched.forEach((item, idx) => {
          if (!item || !item.ok) {
            // Gemini 的 blob: 图片用 fetch 会被页面策略拦住，稍后改用 canvas 读像素
            if (String(pageItems[idx].src).startsWith('blob:')) failed.push(pageItems[idx]);
            else this.log('图片抓取失败：' + (item && item.error ? item.error : '未知原因'));
            return;
          }
          const pd = OrcaBrowser.parseDataUrl(item.data);
          if (!pd) return;
          const mime = OrcaBrowser.normalizeImageMime(pd.mime || item.type, pd.data);
          if (!mime || !pd.data || pd.data.length > 11 * 1024 * 1024) return;
          out.push({ mime, data: pd.data, alt: pageItems[idx].alt || '' });
        });
        if (failed.length) {
          const fallback = await this.canvasImages(page, failed.map(x => x.src), 60000);
          fallback.forEach((item, idx) => {
            if (!item || !item.ok) {
              this.log('canvas 抓图失败：' + (item && item.error ? item.error : '未知原因'));
              return;
            }
            const pd = OrcaBrowser.parseDataUrl(item.data);
            if (!pd) return;
            const mime = OrcaBrowser.normalizeImageMime(pd.mime, pd.data);
            if (!mime || !pd.data || pd.data.length > 11 * 1024 * 1024) return;
            out.push({ mime, data: pd.data, alt: failed[idx].alt || '' });
          });
        }
      } catch (err) {
        this.log('图片抓取失败：' + (err && err.message ? err.message : err));
      }
    }
    return out;
  }

  /* 兜底：把页面里已经加载的 <img> 画到 canvas 再导出 data URL（blob 抓不到时用） */
  async canvasImages(page, urls, timeoutMs = 60000) {
    if (!urls.length) return [];
    const script = `(() => {
      const urls = ${JSON.stringify(urls)};
      const imgs = Array.from(document.querySelectorAll('img'));
      const out = [];
      for (const u of urls) {
        try {
          const img = imgs.find(im => String(im.currentSrc || im.src || '') === u);
          if (!img || !img.naturalWidth || !img.naturalHeight) throw new Error('找不到已加载的图片');
          const c = document.createElement('canvas');
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0);
          out.push({ ok: true, data: c.toDataURL('image/png') });
        } catch (e) {
          out.push({ ok: false, error: String((e && e.message) || e) });
        }
      }
      return JSON.stringify(out);
    })()`;
    try {
      const parsed = await this.evalJson(page, script, timeoutMs);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      this.log('canvas 抓图失败：' + (err && err.message ? err.message : err));
      return urls.map(() => ({ ok: false, error: 'canvas 抓图失败' }));
    }
  }

  /* 抓取回复里的视频（豆包视频生成）：mp4/webm 等，最多 2 个，单个不超过 24MB */
  async captureVideos(page, videos) {
    const picked = (videos || []).slice(0, 2);
    const out = [];
    const allowed = /^video\/(mp4|webm|quicktime|ogg)$/;
    const pageItems = [];
    const lazyCount = picked.filter(v => v && v.lazy && !v.src).length;
    for (const v of picked) {
      const src = String((v && v.src) || '');
      // 豆包视频卡片要点播放才挂 <video>，单独处理
      if (!src && v && v.lazy) continue;
      if (!src) continue;
      const alt = String((v && v.alt) || '');
      if (src.startsWith('data:')) {
        const pd = OrcaBrowser.parseDataUrl(src);
        if (!pd) continue;
        const mime = allowed.test(pd.mime) ? pd.mime : 'video/mp4';
        if (pd.data && pd.data.length <= 32 * 1024 * 1024) out.push({ mime, data: pd.data, alt });
        continue;
      }
      if (src.startsWith('blob:')) {
        pageItems.push({ src, alt });
        continue;
      }
      if (/^https?:/i.test(src)) {
        try {
          const got = await this.fetchUrlAsBase64(src, 24 * 1024 * 1024);
          const mime = allowed.test(got.type) ? got.type : 'video/mp4';
          if (got.data && got.data.length <= 32 * 1024 * 1024) out.push({ mime, data: got.data, alt });
          continue;
        } catch (err) {
          this.log('视频下载失败，改用页面抓取：' + (err && err.message ? err.message : err));
        }
      }
      pageItems.push({ src, alt });
    }
    if (pageItems.length) {
      try {
        const fetched = await this.fetchViaPage(page, pageItems.map(x => x.src), 120000);
        fetched.forEach((item, idx) => {
          if (!item || !item.ok) {
            this.log('视频抓取失败：' + (item && item.error ? item.error : '未知原因'));
            return;
          }
          const pd = OrcaBrowser.parseDataUrl(item.data);
          if (!pd) return;
          const mime = allowed.test(pd.mime || item.type) ? (pd.mime || item.type) : 'video/mp4';
          if (!pd.data || pd.data.length > 32 * 1024 * 1024) return;
          out.push({ mime, data: pd.data, alt: pageItems[idx].alt || '' });
        });
      } catch (err) {
        this.log('视频抓取失败：' + (err && err.message ? err.message : err));
      }
    }
    if (lazyCount) {
      try {
        const lazy = await this.captureLazyVideos(page, Math.min(lazyCount, 2));
        for (const item of lazy) {
          if (!item || !item.ok || !item.src) {
            this.log('懒加载视频抓取失败：' + (item && item.error ? item.error : '未知原因'));
            continue;
          }
          try {
            const got = await this.fetchUrlAsBase64(item.src, 24 * 1024 * 1024);
            const mime = allowed.test(got.type) ? got.type : 'video/mp4';
            if (got.data && got.data.length <= 32 * 1024 * 1024) out.push({ mime, data: got.data, alt: item.alt || '' });
          } catch (err) {
            this.log('视频下载失败，改用页面抓取：' + (err && err.message ? err.message : err));
            const fetched = await this.fetchViaPage(page, [item.src], 120000).catch(() => []);
            const one = fetched[0];
            if (!one || !one.ok) continue;
            const pd = OrcaBrowser.parseDataUrl(one.data);
            if (!pd) continue;
            const mime = allowed.test(pd.mime || one.type) ? (pd.mime || one.type) : 'video/mp4';
            if (pd.data && pd.data.length <= 32 * 1024 * 1024) out.push({ mime, data: pd.data, alt: item.alt || '' });
          }
        }
      } catch (err) {
        this.log('懒加载视频抓取失败：' + (err && err.message ? err.message : err));
      }
    }
    return out;
  }

  /*
   * 豆包视频卡片默认只有封面，点播放后 <video> 才会挂到右侧画布面板。
   * 这里点一下播放、等视频地址出现，取到 URL 后按 Esc 关掉画布，避免打断后续操作。
   */
  async captureLazyVideos(page, max = 1) {
    const script = `(async () => {
      const root = document.querySelector('[data-council-pick="1"]');
      if (!root) return JSON.stringify([]);
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      const cards = Array.from(root.querySelectorAll('[class*="block-video"], [class*="video-player-wrapper"]'));
      const out = [];
      for (const card of cards.slice(0, ${Math.max(1, Math.min(max, 2))})) {
        const play = card.querySelector('[class*="play-icon-wrapper"], [class*="play-icon"], .xgplayer-play') || card;
        const r = play.getBoundingClientRect();
        const x = r.x + r.width / 2;
        const y = r.y + r.height / 2;
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          try {
            const Ev = t.indexOf('pointer') === 0 ? PointerEvent : MouseEvent;
            play.dispatchEvent(new Ev(t, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 }));
          } catch (e) {}
        }
        let video = null;
        for (let i = 0; i < 50; i += 1) {
          await sleep(200);
          const canvas = document.querySelector('[data-testid="canvas_panel_container"]');
          const vids = Array.from((canvas || document).querySelectorAll('video')).filter(v => {
            const rr = v.getBoundingClientRect();
            return rr.width > 1 && rr.height > 1;
          });
          if (vids.length) { video = vids[vids.length - 1]; break; }
        }
        const src = video ? String(video.currentSrc || video.src || (video.querySelector('source') ? video.querySelector('source').src : '') || '') : '';
        const cover = card.querySelector('img');
        out.push({
          ok: !!src,
          src,
          alt: String((cover && cover.alt) || ''),
          w: video ? video.videoWidth || 0 : 0,
          h: video ? video.videoHeight || 0 : 0,
          error: src ? '' : '点击播放后没有出现视频'
        });
      }
      return JSON.stringify(out);
    })()`;
    let parsed = [];
    try {
      parsed = await this.evalJson(page, script, 90000);
    } catch (err) {
      this.log('懒加载视频抓取失败：' + (err && err.message ? err.message : err));
    } finally {
      // 画布面板会挡住页面，取完就关掉；没有打开时 Esc 也不会造成副作用
      await this.run(['keypress', '--page', page, '--key', 'Escape'], { timeoutMs: 30000 }).catch(() => {});
    }
    return Array.isArray(parsed) ? parsed : [];
  }

  /*
   * 抓取回复里的可交互 HTML（Gemini 的 inline-preview / 豆包、ChatGPT 的 HTML 代码块）。
   * 直接在当前页面里找目标回复块：Gemini 预览的源码在 Monaco 编辑器里，
   * 必要时切换一下「代码」标签再读出来，读完切回「预览」。
   */
  async captureArtifacts(page) {
    const script = `(async () => {
      const root = document.querySelector('[data-council-pick="1"]');
      if (!root) return JSON.stringify([]);
      const out = [];
      const seen = new Set();
      const looksHtml = s => {
        const t = String(s || '').trim();
        if (!t) return false;
        if (/^(?:<!doctype\\s+html|<html[\\s>]|<svg[\\s>])/i.test(t)) return true;
        return /<html[\\s>]/i.test(t) && /<\\/html>/i.test(t);
      };
      const clean = raw => {
        let s = String(raw == null ? '' : raw).replace(/\\u00a0/g, ' ');
        const m = /<!doctype\\s+html|<html[\\s>]|<svg[\\s>]/i.exec(s);
        if (m) s = s.slice(m.index);
        return s.trim();
      };
      const titleOf = s => {
        const m = /<title[^>]*>([\\s\\S]*?)<\\/title>/i.exec(String(s || ''));
        return m ? m[1].replace(/\\s+/g, ' ').trim().slice(0, 100) : '';
      };
      const push = (raw, title) => {
        const source = clean(raw);
        if (!looksHtml(source) || source.length < 50 || source.length > 600 * 1024) return;
        const key = source.length + ':' + source.slice(0, 160);
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ kind: 'html', title: String(title || titleOf(source) || '交互式 HTML').slice(0, 120), source });
      };
      const sleep = ms => new Promise(r => setTimeout(r, ms));
      let previews = [];
      try { previews = Array.from(root.querySelectorAll('inline-preview')); } catch (e) {}
      for (const ip of previews) {
        let title = '';
        try {
          const lines = String(ip.innerText || '').split('\\n').map(x => x.trim()).filter(Boolean);
          title = lines.find(x => !/^(代码|预览|导出|Code|Preview)$/i.test(x) && !/^[<{}]/.test(x) && x.length <= 80) || '';
        } catch (e) {}
        const readEditor = () => {
          try {
            const m = window.monaco;
            const editors = (m && m.editor && m.editor.getEditors) ? m.editor.getEditors() : [];
            for (const ed of editors) {
              const node = ed.getDomNode && ed.getDomNode();
              if (node && ip.contains(node)) {
                const model = ed.getModel && ed.getModel();
                const v = model && model.getValue && model.getValue();
                if (v && looksHtml(v)) return v;
              }
            }
          } catch (e) {}
          try {
            const pre = ip.querySelector('pre');
            if (pre && pre.textContent && String(pre.textContent).length > 50) return pre.textContent;
          } catch (e) {}
          return '';
        };
        let value = readEditor();
        if (!looksHtml(value)) {
          let codeBtn = null;
          try {
            codeBtn = Array.from(ip.querySelectorAll('button')).find(b => /^(代码|Code)$/i.test((b.innerText || '').trim()) || b.getAttribute('aria-label') === '代码');
          } catch (e) {}
          if (codeBtn) {
            try { codeBtn.click(); } catch (e) {}
            for (let i = 0; i < 25; i += 1) {
              await sleep(150);
              value = readEditor();
              if (looksHtml(value)) break;
            }
            try {
              const pv = Array.from(ip.querySelectorAll('button')).find(b => /^(预览|Preview)$/i.test((b.innerText || '').trim()));
              if (pv) pv.click();
            } catch (e) {}
          }
        }
        if (looksHtml(value)) push(value, title);
      }
      let pres = [];
      try { pres = Array.from(root.querySelectorAll('pre')); } catch (e) {}
      for (const pre of pres) {
        if (pre.closest && pre.closest('inline-preview')) continue;
        const txt = String(pre.textContent || '');
        if (txt.length > 600 * 1024) continue;
        if (looksHtml(txt)) push(txt, '');
      }
      let frames = [];
      try { frames = Array.from(root.querySelectorAll('iframe')); } catch (e) {}
      for (const fr of frames) {
        const doc = fr.getAttribute && fr.getAttribute('srcdoc');
        if (doc) push(doc, '');
      }
      try { root.removeAttribute('data-council-pick'); } catch (e) {}
      return JSON.stringify(out);
    })()`;
    try {
      const parsed = await this.evalJson(page, script, 60000);
      if (!Array.isArray(parsed)) return [];
      const out = [];
      for (const item of parsed) {
        if (!item || item.kind !== 'html') continue;
        const source = String(item.source || '');
        if (!source || source.length > 600 * 1024) continue;
        out.push({
          kind: 'html',
          title: String(item.title || '交互式 HTML').slice(0, 120),
          source
        });
        if (out.length >= 3) break;
      }
      return out;
    } catch (err) {
      this.log('HTML 预览抓取失败：' + (err && err.message ? err.message : err));
      return [];
    }
  }

  async state(site, options = {}) {
    const cfg = await this.configsFor(site);
    return this.withPage(site, page => this.stateOn(page, cfg), options);
  }

  async status(site, options = {}) {
    const cfg = await this.configsFor(site);
    let state;
    try {
      state = await this.state(site, options);
    } catch (err) {
      if (err && err.code === 'NO_TAB') {
        return {
          site,
          status: 'not-open',
          url: cfg.url,
          hint: '还没有打开 ' + cfg.url + ' 标签页；先在设置里点「打开登录页」，或向这家问一次后再检查。'
        };
      }
      throw err;
    }
    const status = statusFromState(state);
    const out = { site, status, url: (state && state.url) || cfg.url };
    if (status === 'selector-missing') out.hint = '页面上找不到登录标记，可能改版；改 selectors/' + site + '.json';
    return out;
  }

  async screenshot(site, path, options = {}) {
    const page = await this.ensurePage(site, options);
    const result = await this.run(['screenshot', '--page', page], { timeoutMs: 60000 });
    if (!result || !result.path) return '';
    if (path) {
      await mkdir(dirname(path), { recursive: true }).catch(() => {});
      await copyFile(result.path, path).catch(() => {});
      return path;
    }
    return result.path;
  }

  /*
   * 回到「新对话」页再开始：否则第一轮会接在你上次打开的那条旧对话后面，
   * 模型会带着旧上下文回答，也会弄乱你自己在用的会话。
   */
  async openFresh(site, page, cfg) {
    await this.run(['exec', '--page', page, '--command', 'open ' + cfg.url], { timeoutMs: 45000 });
    const deadline = Date.now() + 25000;
    const pollMs = this.pollMs || cfg.pollMs || 800;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      const st = await this.stateOn(page, cfg);
      if (st && st.inputSel) return true;
    }
    return false;
  }

  /*
   * 发一句提示词并等回复稳定。
   * 返回 { status, text }；非 ok 不抛错，由上层决定怎么展示。
   */
  async send(site, prompt, options = {}) {
    const cfg = await this.configsFor(site);
    const timeoutMs = options.timeoutMs || cfg.timeoutMs || 180000;
    const settleMs = this.settleMs || cfg.settleMs || 2500;
    const pollMs = this.pollMs || cfg.pollMs || 800;

    return this.withPage(site, async page => {
      if (options.fresh) {
        const ready = await this.openFresh(site, page, cfg);
        if (!ready) {
          return { status: 'selector-missing', text: '', hint: '新对话页没加载出来（输入框一直没出现）' };
        }
      }
      const before = await this.stateOn(page, cfg);
      if (!before) return { status: 'selector-missing', text: '', hint: '读不到页面状态' };
      if (before.blocked) return { status: 'blocked', text: '' };
      if (before.loggedOut) return { status: 'not-logged-in', text: '' };

      const inputSel = before.inputSel;
      if (!inputSel) return { status: 'selector-missing', text: '', hint: '找不到输入框，站点可能改版' };

      await this.run(['fill', '--page', page, '--selector', inputSel, '--value', prompt], { timeoutMs: 45000 });

      const sendSel = before.sendSel || '';
      if (sendSel) {
        await this.run(['click', '--page', page, '--selector', sendSel], { timeoutMs: 30000 }).catch(() =>
          this.run(['keypress', '--page', page, '--key', 'Enter'], { timeoutMs: 30000 })
        );
      } else {
        await this.run(['keypress', '--page', page, '--key', 'Enter'], { timeoutMs: 30000 });
      }

      const blocksOf = state => {
        if (!state) return [];
        if (Array.isArray(state.blocks)) return state.blocks;
        return (Array.isArray(state.answers) ? state.answers : []).map(text => ({ text, images: [] }));
      };
      const sigOf = block => {
        if (!block) return '';
        const images = Array.isArray(block.images) ? block.images : [];
        const videos = Array.isArray(block.videos) ? block.videos : [];
        const previews = Array.isArray(block.previews) ? block.previews : [];
        return JSON.stringify([
          String(block.text || ''),
          images.map(im => String((im && im.src) || '')),
          videos.map(v => String((v && v.src) || (v && v.lazy ? 'lazy-video' : ''))),
          previews.map(p => String((p && p.kind) || '') + ':' + String((p && p.title) || ''))
        ]);
      };
      // 豆包视频等异步任务会先回复「生成好后我会主动发送给你」，此时页面不忙但还没产物，
      // 需要继续等新回复出现，不能把中间提示当成最终回复。
      const pendingReply = t => {
        const s = String(t || '');
        if (/(?:视频|图片|图像|预览|内容).{0,16}(?:生成好后|生成完成后|制作好后).{0,20}(?:主动)?(?:发送|发给你|通知)/.test(s)) return true;
        if (/(?:正在|还在|继续)(?:生成|制作|渲染).{0,8}(?:视频|图片|图像|预览)/.test(s)) return true;
        return false;
      };
      // 用户要视频、或刚回复「确认」时，豆包会先流式输出一句「我将为你生成…」，
      // 停顿几秒后才补上「大约需要 1-3 分钟」。只看文字稳定会在停顿处误判完成。
      const wantsVideo = /(?:生成|做|来|画).{0,10}(?:视频|短片)|(?:视频|短片).{0,10}(?:生成|做)|^\s*确认\s*$/.test(String(prompt || ''));
      const awaitingVideo = (t, block) => {
        if (!wantsVideo) return false;
        const s = String(t || '');
        const videos = block && Array.isArray(block.videos) ? block.videos : [];
        const previews = block && Array.isArray(block.previews) ? block.previews : [];
        if (videos.length || previews.length) return false;
        if (/(?:确认参数|参数确认|请先确认|确认后我再开始)/.test(s)) return false;
        if (/(?:失败|出错|无法|抱歉).{0,12}(?:视频|生成)|(?:视频|生成).{0,12}(?:失败|出错|无法)/.test(s)) return false;
        return /(?:生成|制作|渲染).{0,12}视频|视频.{0,12}(?:生成|制作|渲染)/.test(s);
      };
      const beforeBlocks = blocksOf(before);
      const beforeText = beforeBlocks.length ? sigOf(beforeBlocks[beforeBlocks.length - 1]) : '';
      const started = Date.now();
      let last = '';
      let lastText = '';
      let stableSince = 0;
      let sawNew = false;

      while (Date.now() - started < timeoutMs) {
        if (options.signal && options.signal.aborted) {
          const err = new Error('已停止');
          err.code = 'ABORTED';
          throw err;
        }
        await sleep(pollMs);
        const now = await this.stateOn(page, cfg);
        if (!now) continue;
        if (now.blocked) return { status: 'blocked', text: '' };
        const blocks = blocksOf(now);
        const newestBlock = blocks.length ? blocks[blocks.length - 1] : null;
        const newest = newestBlock ? String(newestBlock.text || '') : '';
        const images = newestBlock && Array.isArray(newestBlock.images) ? newestBlock.images : [];
        const videos = newestBlock && Array.isArray(newestBlock.videos) ? newestBlock.videos : [];
        const previews = newestBlock && Array.isArray(newestBlock.previews) ? newestBlock.previews : [];
        if (blocks.length > beforeBlocks.length || (newestBlock && sigOf(newestBlock) !== beforeText)) sawNew = true;
        const hasContent = !!(newest || images.length || videos.length || previews.length);
        const imagesReady = images.every(im => !im || im.loaded !== false);
        const videosReady = videos.every(v => !v || v.loaded !== false);

        if (sawNew && hasContent && imagesReady && videosReady) {
          const sig = sigOf(newestBlock);
          if (sig === last) {
            if (!now.busy && !pendingReply(newest) && !awaitingVideo(newest, newestBlock) && Date.now() - stableSince >= settleMs) {
              const captured = images.length
                ? await this.captureImages(page, images).catch(() => [])
                : [];
              const capturedVideos = videos.length
                ? await this.captureVideos(page, videos).catch(() => [])
                : [];
              const capturedHtmls = await this.captureArtifacts(page).catch(() => []);
              return {
                status: 'ok',
                text: newest,
                images: captured,
                videos: capturedVideos,
                htmls: capturedHtmls
              };
            }
          } else {
            last = sig;
            lastText = newest;
            stableSince = Date.now();
          }
        } else if (now.busy) {
          stableSince = Date.now();
        }
      }
      return { status: 'timeout', text: lastText, hint: '等待回复超时（' + Math.round(timeoutMs / 1000) + ' 秒）' };
    }, { create: options.create !== false });
  }

  adapter(site) {
    const self = this;
    const member = C.MEMBER_BY_ID[site];
    return {
      id: site,
      name: member ? member.name : site,
      mode: 'browser',
      async reply(messages, opts = {}) {
        const prompt = messages[messages.length - 1].content;
        const result = await self.send(site, prompt, { signal: opts.signal, fresh: opts.fresh });
        if (result.status === 'ok') {
          const images = Array.isArray(result.images) ? result.images : [];
          const videos = Array.isArray(result.videos) ? result.videos : [];
          const htmls = Array.isArray(result.htmls) ? result.htmls : [];
          if (!images.length && !videos.length && !htmls.length) return result.text || '';
          const out = { text: result.text || '' };
          if (images.length) out.images = images;
          if (videos.length) out.videos = videos;
          if (htmls.length) out.htmls = htmls;
          return out;
        }
        const labels = {
          'not-logged-in': '这个 Orca 标签页还没登录，请在那页里登录一次',
          blocked: '页面出现人机验证/拦截，请手动在该标签页完成后再试',
          'selector-missing': '页面结构变了，找不到输入框或回复（改 selectors/' + site + '.json）',
          timeout: '等待网页回复超时'
        };
        throw Object.assign(new Error(labels[result.status] || '网页模式失败：' + result.status), {
          code: String(result.status || 'error').toUpperCase().replace(/-/g, '_')
        });
      }
    };
  }
}

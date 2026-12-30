import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { pageScript, statusFromState, samePage, OrcaBrowser, loadAllSiteConfigs, resolveCli, SITES } from '../adapters/browser.mjs'

test('Windows 下使用资源目录里的 CLI，避免从工作目录启动同名桌面程序', () => {
  const env = { ORCA_APP_RESOURCES_PATH: 'C:\\Program Files\\Orca\\resources\\' }
  assert.equal(resolveCli(env, 'win32'), 'C:\\Program Files\\Orca\\resources\\bin\\orca.exe')
  assert.equal(resolveCli({ ...env, ORCA_CLI_COMMAND: 'custom-orca' }, 'win32'), 'custom-orca')
})

test('没有资源目录或不在 Windows 时仍按命令名查找 CLI', () => {
  assert.equal(resolveCli({}, 'win32'), 'orca')
  assert.equal(resolveCli({ ORCA_APP_RESOURCES_PATH: '/app/resources' }, 'linux'), 'orca')
  assert.equal(resolveCli({ ORCA_CLI_COMMAND: '/custom/orca' }, 'darwin'), '/custom/orca')
})

/* 假 CLI：按页返回脚本化状态，记录调用 */
function fakeCli(plan) {
  const calls = []
  const runner = async args => {
    calls.push(args)
    const kind = args[0]
    if (kind === 'tab' && args[1] === 'list') return { tabs: plan.tabs || [] }
    if (kind === 'tab' && args[1] === 'create') {
      const id = 'page-' + args[args.indexOf('--url') + 1].replace(/\W/g, '').slice(0, 12)
      plan.tabs = (plan.tabs || []).concat([{ browserPageId: id, url: args[args.indexOf('--url') + 1], title: '' }])
      return { browserPageId: id }
    }
    if (kind === 'eval') {
      const text = plan.eval ? await plan.eval(args, calls) : null
      return { result: JSON.stringify(text) }
    }
    if (kind === 'exec') return { ok: true }
    if (kind === 'screenshot') return { path: '' }
    if (kind === 'fill' || kind === 'keypress' || kind === 'click') return { ok: true }
    throw Object.assign(new Error('unexpected ' + args.join(' ')), { code: 'UNEXPECTED' })
  }
  return { runner, calls }
}

const CONFIG = {
  chip: {
    id: 'chip',
    name: 'Chip',
    url: 'https://chip.example/chat',
    match: 'https://chip.example/',
    settleMs: 1,
    timeoutMs: 600,
    pollMs: 20,
    login: { blocked: ['#blocked'], loggedOut: ['text=登录'], loggedIn: ['#input'] },
    input: ['#input'],
    send: ['#send'],
    answer: ['#answer'],
    busy: ['#busy']
  }
}

function browserWith(runner) {
  return new OrcaBrowser({ configs: CONFIG, run: runner, settleMs: 1, pollMs: 20 })
}

test('状态判断：先看拦截，再看未登录，最后才算已登录', () => {
  assert.equal(statusFromState({ blocked: true, loggedOut: true, loggedIn: true }), 'blocked')
  assert.equal(statusFromState({ blocked: false, loggedOut: true, loggedIn: true }), 'not-logged-in')
  assert.equal(statusFromState({ blocked: false, loggedOut: false, loggedIn: true }), 'logged-in')
  assert.equal(statusFromState({ blocked: false, loggedOut: false, loggedIn: false }), 'selector-missing')
  assert.equal(statusFromState(null), 'selector-missing')
})

test('页面脚本里带上了配置的选择器，并且用纯文本匹配处理 text= 写法', () => {
  const script = pageScript(CONFIG.chip)
  assert.ok(script.includes('#input'))
  assert.ok(script.includes('text=登录'))
  assert.ok(script.includes('innerText'))
  // 生成的脚本必须是合法 JS（不能直接 eval 页面 API，只检查语法）
  assert.doesNotThrow(() => new Function('return ' + script))
})

test('同一选择器匹配到多个节点时，只要有一个可见就算命中（隐藏的副本不算）', () => {
  // 真实页面里侧栏常留一份隐藏的账号入口；只看第一个节点会把已登录误判成缺失
  const script = pageScript(CONFIG.chip)
  const hidden = { getBoundingClientRect: () => ({ width: 0, height: 0 }), innerText: '' }
  const visible = { getBoundingClientRect: () => ({ width: 12, height: 12 }), innerText: '' }
  const doc = {
    title: '',
    querySelectorAll: sel => (sel === '#input' ? [hidden, visible] : []),
    querySelector: sel => (sel === '#input' ? hidden : null)
  }
  const run = new Function('document', 'location', 'getComputedStyle', 'return ' + script)
  const state = JSON.parse(
    run(doc, { href: 'https://chip.example/chat' }, () => ({ visibility: 'visible', display: 'block', opacity: '1' }))
  )
  assert.equal(state.loggedIn, true)
  assert.equal(state.inputSel, '#input')
})

test('stripPrefix 去掉站点自带的「XXX 说：」前缀', () => {
  const cfg = Object.assign({}, CONFIG.chip, {
    answer: ['#answer'],
    stripPrefix: ['Chip 说：']
  })
  const node = { innerText: 'Chip 说：\n\n先说结论', getBoundingClientRect: () => ({ width: 9, height: 9 }) }
  const doc = { title: '', querySelectorAll: sel => (sel === '#answer' ? [node] : []), querySelector: () => null }
  const run = new Function('document', 'location', 'getComputedStyle', 'return ' + pageScript(cfg))
  const state = JSON.parse(run(doc, { href: 'https://chip.example/' }, () => ({ visibility: 'visible', display: 'block', opacity: '1' })))
  assert.deepEqual(state.answers, ['先说结论'])
})

test('三家的选择器配置都能加载，输入框 / 回复节点 / 登录标记齐全', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const configs = await loadAllSiteConfigs(root);
  for (const site of SITES) {
    const cfg = configs[site];
    assert.ok(cfg.input.length, site + ' 缺输入框选择器');
    assert.ok(cfg.answer.length, site + ' 缺回复节点选择器');
    assert.ok(cfg.login.loggedIn.length, site + ' 缺已登录标记');
    assert.ok(cfg.login.loggedOut.length, site + ' 缺未登录标记');
  }
})

test('标签页按 origin 复用，不重复开新页', async () => {
  const { runner, calls } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat/abc' }],
    eval: () => ({ url: 'https://chip.example/chat/abc', loggedIn: true, answers: [] })
  })
  const browser = browserWith(runner)
  const page = await browser.ensurePage('chip')
  assert.equal(page, 'p1')
  assert.equal(calls.filter(c => c[1] === 'create').length, 0)
  await browser.ensurePage('chip')
  assert.equal(calls.filter(c => c[0] === 'tab').length, 1, '第二次不应该再查 tab 列表')
})

test('页面关闭后重新打开一次再继续', async () => {
  let evalCount = 0
  const { runner } = fakeCli({
    tabs: [],
    eval: () => {
      evalCount += 1
      if (evalCount === 1) throw Object.assign(new Error('tab gone'), { code: 'browser_tab_not_found' })
      return { url: 'https://chip.example/', loggedIn: true, inputSel: '#input', answers: [] }
    }
  })
  const browser = browserWith(runner)
  const status = await browser.status('chip')
  assert.equal(status.status, 'logged-in')
  assert.equal(evalCount, 2)
})

test('发送并等待回复稳定后返回全文', async () => {
  let phase = 0
  const { runner, calls } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: () => {
      phase += 1
      if (phase === 1) return { url: 'u', loggedIn: true, inputSel: '#input', sendSel: '#send', answers: ['旧回答'] }
      if (phase === 2) return { url: 'u', loggedIn: true, answers: ['旧回答', '半句'] }
      return { url: 'u', loggedIn: true, answers: ['旧回答', '完整回答。'] }
    }
  })
  const browser = browserWith(runner)
  const result = await browser.send('chip', '问题')
  assert.equal(result.status, 'ok')
  assert.equal(result.text, '完整回答。')
  assert.ok(calls.some(c => c[0] === 'fill' && c.includes('问题')))
  assert.ok(calls.some(c => c[0] === 'click'), '有发送按钮时应该点按钮')
})

test('新讨论第一轮先回到干净的新对话页，不往旧对话里插话', async () => {
  let phase = 0
  const { runner, calls } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat/old-thread' }],
    eval: () => {
      phase += 1
      if (phase === 1) return { url: 'https://chip.example/chat', inputSel: '#input', answers: [] }
      if (phase === 2) return { url: 'https://chip.example/chat', inputSel: '#input', answers: [] }
      return { url: 'https://chip.example/chat', inputSel: '#input', answers: ['新回答'], busy: false }
    }
  })
  const browser = browserWith(runner)
  const result = await browser.send('chip', '你好', { fresh: true })
  assert.equal(result.status, 'ok')
  const exec = calls.find(c => c[0] === 'exec')
  assert.ok(exec, '应该用 exec 打开新对话页')
  assert.ok(exec.join(' ').includes('open https://chip.example/chat'), '要打开配置里的新对话地址')
  const firstFill = calls.findIndex(c => c[0] === 'fill')
  const execIndex = calls.indexOf(exec)
  assert.ok(execIndex < firstFill, '先回新对话页，再填字')
})

test('没有发送按钮时退回回车', async () => {
  const configs = { chip: { ...CONFIG.chip, send: [] } }
  let phase = 0
  const { runner, calls } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: () => {
      phase += 1
      if (phase === 1) return { url: 'u', loggedIn: true, inputSel: '#input', answers: [] }
      return { url: 'u', loggedIn: true, answers: ['回答'] }
    }
  })
  const browser = new OrcaBrowser({ configs, run: runner, settleMs: 1, pollMs: 20 })
  const result = await browser.send('chip', '问题')
  assert.equal(result.status, 'ok')
  assert.ok(calls.some(c => c[0] === 'keypress' && c.includes('Enter')))
})

test('未登录 / 被拦截 / 找不到输入框都不发消息', async () => {
  const cases = [
    [{ url: 'u', loggedOut: true }, 'not-logged-in'],
    [{ url: 'u', blocked: true }, 'blocked'],
    [{ url: 'u', inputSel: '' }, 'selector-missing']
  ]
  for (const [state, expected] of cases) {
    const { runner, calls } = fakeCli({
      tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
      eval: () => state
    })
    const browser = browserWith(runner)
    const result = await browser.send('chip', '问题')
    assert.equal(result.status, expected)
    assert.equal(calls.filter(c => c[0] === 'fill').length, 0, expected + ' 时不该填字')
  }
})

test('一直不出现新回复就超时，不假装成功', async () => {
  const { runner } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: () => ({ url: 'u', loggedIn: true, inputSel: '#input', answers: ['旧回答'] })
  })
  const browser = browserWith(runner)
  const result = await browser.send('chip', '问题')
  assert.equal(result.status, 'timeout')
  assert.equal(result.text, '')
})

test('回复过程中出现拦截，立即停下并报 blocked', async () => {
  let phase = 0
  const { runner } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: () => {
      phase += 1
      if (phase === 1) return { url: 'u', loggedIn: true, inputSel: '#input', answers: [] }
      return { url: 'u', loggedIn: true, blocked: true, answers: [] }
    }
  })
  const browser = browserWith(runner)
  const result = await browser.send('chip', '问题')
  assert.equal(result.status, 'blocked')
})

test('适配器把失败翻译成中文错误，成功时返回纯文本', async () => {
  let phase = 0
  const { runner } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: () => {
      phase += 1
      if (phase === 1) return { url: 'u', inputSel: '#input', answers: [] }
      return { url: 'u', answers: ['好'] }
    }
  })
  const browser = new OrcaBrowser({ configs: { ...CONFIG, chatgpt: { ...CONFIG.chip, id: 'chatgpt', name: 'ChatGPT' } }, run: runner, settleMs: 1, pollMs: 20 })
  const adapter = browser.adapter('chatgpt')
  assert.equal(adapter.id, 'chatgpt')
  assert.equal(await adapter.reply([{ role: 'user', content: '问题' }]), '好')

  const blocked = new OrcaBrowser({
    configs: CONFIG,
    run: async args => (args[0] === 'tab' ? { tabs: [{ browserPageId: 'p', url: 'https://chip.example/' }] } : { result: JSON.stringify({ loggedOut: true }) }),
    settleMs: 1,
    pollMs: 20
  })
  await assert.rejects(() => blocked.adapter('chip').reply([{ role: 'user', content: '问题' }]), /没登录/)
})

test('生图回复：新回复节点里的图片加载完成后抓成 data URL 返回，不判超时', async () => {
  let statePhase = 0
  const captureCalls = []
  const { runner } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: args => {
      const expr = args[args.indexOf('--expression') + 1] || ''
      if (expr.includes('FileReader')) {
        captureCalls.push(expr)
        return [{ ok: true, data: 'data:image/png;base64,iVBORw0KGgo=' }]
      }
      statePhase += 1
      if (statePhase === 1) {
        return { url: 'u', loggedIn: true, inputSel: '#input', blocks: [{ text: '旧回答', images: [] }] }
      }
      if (statePhase === 2) {
        return { url: 'u', busy: true, blocks: [{ text: '旧回答', images: [] }, { text: '正在创建图像 10%', images: [] }] }
      }
      if (statePhase === 3) {
        return { url: 'u', busy: true, blocks: [{ text: '旧回答', images: [] }, { text: '', images: [] }] }
      }
      if (statePhase === 4) {
        return {
          url: 'u',
          busy: true,
          blocks: [{ text: '旧回答', images: [] }, { text: '', images: [{ src: 'blob:fish', alt: '已生成图像 1', loaded: false }] }]
        }
      }
      return {
        url: 'u',
        busy: false,
        blocks: [{ text: '旧回答', images: [] }, { text: '', images: [{ src: 'blob:fish', alt: '已生成图像 1', loaded: true }] }]
      }
    }
  })
  const browser = browserWith(runner)
  const result = await browser.send('chip', '画一条鱼')
  assert.equal(result.status, 'ok')
  assert.equal(result.text, '')
  assert.deepEqual(result.images, [{ mime: 'image/png', data: 'iVBORw0KGgo=', alt: '已生成图像 1' }])
  assert.equal(captureCalls.length, 1, '只抓一次图')
  assert.ok(captureCalls[0].includes('blob:fish'), '抓取脚本要带上图片地址')
})

test('生图回复：图片加载完且稳定后由适配器返回 { text, images }', async () => {
  let statePhase = 0
  const { runner } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: args => {
      const expr = args[args.indexOf('--expression') + 1] || ''
      if (expr.includes('FileReader')) return [{ ok: true, data: 'data:image/png;base64,iVBORw0KGgo=' }]
      statePhase += 1
      if (statePhase === 1) return { url: 'u', inputSel: '#input', answers: [] }
      return { url: 'u', busy: false, blocks: [{ text: '', images: [{ src: 'blob:p', loaded: true }] }] }
    }
  })
  const browser = new OrcaBrowser({ configs: { ...CONFIG, chatgpt: { ...CONFIG.chip, id: 'chatgpt', name: 'ChatGPT' } }, run: runner, settleMs: 1, pollMs: 20 })
  const reply = await browser.adapter('chatgpt').reply([{ role: 'user', content: '画图' }])
  assert.deepEqual(reply, { text: '', images: [{ mime: 'image/png', data: 'iVBORw0KGgo=', alt: '' }] })
})

test('页面脚本识别视频与交互预览，并跳过视频封面图', () => {
  const script = pageScript(CONFIG.chip)
  const answer = {
    innerText: '说明文字',
    getBoundingClientRect: () => ({ width: 300, height: 200 }),
    querySelectorAll: sel => {
      if (sel === 'img') {
        return [{ currentSrc: 'https://cdn.example/cover.jpg', src: '', alt: '', naturalWidth: 640, naturalHeight: 360, complete: true, getBoundingClientRect: () => ({ width: 300, height: 170 }), closest: s => (String(s).includes('xgplayer') ? {} : null) }]
      }
      if (sel === 'video') {
        return [{ currentSrc: 'https://cdn.example/a.mp4', src: '', poster: '', videoWidth: 1280, videoHeight: 720, readyState: 2, getBoundingClientRect: () => ({ width: 300, height: 170 }) }]
      }
      if (sel === 'inline-preview') {
        return [{ innerText: '横向登录流程图\n代码\n预览\n导出', querySelectorAll: () => [], querySelector: () => null }]
      }
      return []
    }
  }
  const doc = {
    title: '',
    querySelectorAll: sel => (sel === '#answer' ? [answer] : []),
    querySelector: () => null
  }
  const run = new Function('document', 'location', 'getComputedStyle', 'return ' + script)
  const state = JSON.parse(run(doc, { href: 'https://chip.example/chat' }, () => ({ visibility: 'visible', display: 'block', opacity: '1' })))
  assert.equal(state.blocks.length, 1)
  assert.equal(state.blocks[0].images.length, 0, '视频封面图不算独立图片')
  assert.equal(state.blocks[0].videos.length, 1)
  assert.equal(state.blocks[0].videos[0].src, 'https://cdn.example/a.mp4')
  assert.deepEqual(state.blocks[0].previews, [{ kind: 'html', title: '横向登录流程图' }])
})

test('富媒体回复：适配器返回视频与交互 HTML，图片与既有字段保持兼容', async () => {
  let phase = 0
  const { runner } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: args => {
      const expr = args[args.indexOf('--expression') + 1] || ''
      if (expr.includes('window.monaco')) {
        return [{ kind: 'html', title: '登录流程图', source: '<!DOCTYPE html><html><body>流程图</body></html>' }]
      }
      phase += 1
      if (phase === 1) return { url: 'u', inputSel: '#input', answers: [] }
      return {
        url: 'u',
        busy: false,
        blocks: [{
          text: '说明',
          images: [],
          videos: [{ src: 'data:video/mp4;base64,AAAA', loaded: true }],
          previews: [{ kind: 'html', title: '登录流程图' }]
        }]
      }
    }
  })
  const browser = new OrcaBrowser({ configs: { ...CONFIG, chatgpt: { ...CONFIG.chip, id: 'chatgpt', name: 'ChatGPT' } }, run: runner, settleMs: 1, pollMs: 20 })
  const reply = await browser.adapter('chatgpt').reply([{ role: 'user', content: '做流程图' }])
  assert.deepEqual(reply.videos, [{ mime: 'video/mp4', data: 'AAAA', alt: '' }])
  assert.equal(reply.htmls.length, 1)
  assert.equal(reply.htmls[0].title, '登录流程图')
  assert.ok(reply.htmls[0].source.includes('流程图'))
  assert.equal(reply.images, undefined)
})

test('异步视频：先回「生成好后主动发送」中间提示时继续等，直到视频真正到达', async () => {
  let phase = 0
  const pending = '本次使用 Seedance 2.0 Mini 生成，大约需要 1-3 分钟。视频生成好后，我会主动发送给你。'
  const { runner } = fakeCli({
    tabs: [{ browserPageId: 'p1', url: 'https://chip.example/chat' }],
    eval: args => {
      const expr = args[args.indexOf('--expression') + 1] || ''
      if (expr.includes('window.monaco')) return []
      phase += 1
      if (phase === 1) return { url: 'u', inputSel: '#input', answers: [] }
      if (phase <= 3) {
        return { url: 'u', busy: false, blocks: [{ text: '旧回答', images: [] }, { text: '我将为你生成一段 5 秒的夕阳海浪视频。', images: [], videos: [], previews: [] }] }
      }
      if (phase <= 6) {
        return { url: 'u', busy: false, blocks: [{ text: '旧回答', images: [] }, { text: pending, images: [], videos: [], previews: [] }] }
      }
      return {
        url: 'u',
        busy: false,
        blocks: [
          { text: '旧回答', images: [] },
          { text: pending, images: [], videos: [], previews: [] },
          {
            text: '你的视频生成好了。',
            images: [],
            videos: [{ src: 'data:video/mp4;base64,AAAA', loaded: true }],
            previews: []
          }
        ]
      }
    }
  })
  const browser = new OrcaBrowser({ configs: { ...CONFIG, doubao: { ...CONFIG.chip, id: 'doubao', name: '豆包' } }, run: runner, settleMs: 1, pollMs: 20 })
  const reply = await browser.adapter('doubao').reply([{ role: 'user', content: '确认' }])
  assert.equal(reply.text, '你的视频生成好了。')
  assert.deepEqual(reply.videos, [{ mime: 'video/mp4', data: 'AAAA', alt: '' }])
  assert.ok(phase >= 7, '应该在流式半句和中间提示之后继续轮询到视频出现：' + phase)
})

test('samePage 只认同源且同路径前缀', () => {
  assert.equal(samePage('https://gemini.google.com/app/abc', 'https://gemini.google.com/'), true)
  assert.equal(samePage('https://chatgpt.com/c/1', 'https://chatgpt.com/'), true)
  assert.equal(samePage('https://www.doubao.com/chat/1', 'https://www.doubao.com/chat'), true)
  assert.equal(samePage('https://evil.example/chatgpt.com/', 'https://chatgpt.com/'), false)
  assert.equal(samePage('', 'https://chatgpt.com/'), false)
})

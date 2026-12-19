// End-to-end check: a fake chat page on :3000 (an allowed frame-ancestor)
// embeds the runner from :3100 in a sandboxed iframe, sends one run message
// per kind, and checks the relayed messages and the nested document.
import { chromium } from 'playwright'
import http from 'node:http'
import fs from 'node:fs'
import { createServer } from './serve.mjs'

const SANDBOX = 'http://localhost:3100'
const PREVIEW_ORIGINS = ['https://webapp-sandbox.tinfoil.sh', 'https://tinfoil-webapp-sandbox-tinfoil.vercel.app']
const VERCEL = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'))
const PREVIEW_HTML = fs.readFileSync(new URL('../dist/preview.html', import.meta.url), 'utf8')
const PARENT_HTML = `<!doctype html><html><body>
<script>
  window.received = []
  window.addEventListener('message', (e) => {
    if (e.source === document.querySelector('iframe')?.contentWindow) window.received.push(e.data)
    if (e.source === document.querySelector('iframe')?.contentWindow && e.data?.type === 'tinfoil-sandbox-image-request' && window.imageReplyData) {
      e.source.postMessage({type: 'tinfoil-sandbox-image', instanceId: e.data.instanceId, requestId: e.data.requestId, dataURL: window.imageReplyData}, '*')
    }
  })
  window.embed = (sandboxAttr, run) => new Promise((resolve) => {
    document.querySelector('iframe')?.remove(); window.received = []
    const f = document.createElement('iframe')
    f.setAttribute('sandbox', sandboxAttr)
    const nonce = Math.random().toString(36).slice(2)
    f.src = '${SANDBOX}/preview#' + nonce
    const onReady = (e) => {
      if (e.source !== f.contentWindow || e.data?.type !== 'tinfoil-sandbox-ready') return
      if (e.data.nonce !== nonce) { window.badNonce = (window.badNonce || 0) + 1; return }
      window.removeEventListener('message', onReady)
      f.contentWindow.postMessage(run, '*'); resolve(true)
    }
    window.addEventListener('message', onReady)
    document.body.appendChild(f)
  })
</script></body></html>`

const sandbox = createServer().listen(3100)
const parent = http.createServer((_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PARENT_HTML)).listen(3000)
const browser = await chromium.launch()
const page = await browser.newPage()
const cspViolations = []
page.on('console', (m) => { if (/Content.Security.Policy|Refused to/.test(m.text())) cspViolations.push(m.text().slice(0, 140)) })
await page.goto('http://localhost:3000/')

const waitFor = (pred, ms = 15000) => page.waitForFunction(pred, null, { timeout: ms }).then(() => page.evaluate(() => window.received))
const nested = () => page.frames().find((f) => f.parentFrame()?.parentFrame() === page.mainFrame())
const results = {}
const check = async (name, fn) => { try { results[name] = await fn() } catch (e) { results[name] = 'FAIL: ' + String(e).split('\n')[0] } }

for (const origin of PREVIEW_ORIGINS) {
  await check(`preview-bootstrap-csp ${origin}`, async () => {
    const condition = origin === PREVIEW_ORIGINS[0] ? 'has' : 'missing'
    const csp = VERCEL.headers.find((block) => block.source === '/(.*)' && block[condition])
      .headers.find((header) => header.key === 'Content-Security-Policy').value
    // A srcdoc frame's 'self' differs from the bootstrap host, exercising
    // the CSP mismatch that prevents Safari's opaque frame from starting.
    const metaCsp = csp.split(';').filter((directive) => !/^\s*(sandbox|frame-ancestors)\b/.test(directive)).join(';')
    const html = PREVIEW_HTML.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${metaCsp}">`)
      .replace('src="/preview.js"', `src="${origin}/preview.js"`)
    await page.route(`${origin}/preview.js`, (route) => route.fulfill({ path: new URL('../dist/preview.js', import.meta.url).pathname, contentType: 'text/javascript' }))
    await page.evaluate((html) => {
      document.querySelector('iframe')?.remove(); window.received = []
      const frame = document.createElement('iframe')
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.srcdoc = html
      document.body.appendChild(frame)
    }, html)
    const got = await waitFor(() => window.received.some((message) => message.type === 'tinfoil-sandbox-ready'))
    const ready = got.find((message) => message.type === 'tinfoil-sandbox-ready')
    return ready.nonce === '' ? 'ok (bootstrap announced readiness)' : 'bad ' + JSON.stringify(ready)
  })
}

await check('html', async () => {
  await page.evaluate((r) => window.embed('allow-scripts', r), { type: 'tinfoil-sandbox-run', kind: 'html', instanceId: 'h1', code: '<h1 style="height:300px">Hello</h1>' })
  // The first report can precede layout (height 0); wait for a laid-out one.
  const got = await waitFor(() => window.received.some((m) => m.type === 'html-preview-height' && m.height > 0))
  const h = got.filter((m) => m.type === 'html-preview-height' && m.height > 0).at(-1)
  return h.instanceId === 'h1' && h.height >= 300 ? 'ok height=' + h.height : 'bad ' + JSON.stringify(h)
})

await check('js', async () => {
  await page.evaluate((r) => window.embed('allow-scripts', r), { type: 'tinfoil-sandbox-run', kind: 'js', instanceId: 'j1', code: 'console.log("hi", {a:1}); 1+2' })
  const got = await waitFor(() => window.received.some((m) => m.type === 'js-preview-output'))
  const out = got.find((m) => m.type === 'js-preview-output').output
  return JSON.stringify(out) === JSON.stringify(['hi {"a":1}', '→ 3']) ? 'ok' : 'bad ' + JSON.stringify(out)
})

await check('js-blocks-network', async () => {
  await page.evaluate((r) => window.embed('allow-scripts', r), { type: 'tinfoil-sandbox-run', kind: 'js', instanceId: 'j2', code: 'fetch("https://example.com").then(()=>console.log("fetched"),()=>console.log("blocked")); "sent"' })
  await waitFor(() => window.received.some((m) => m.type === 'js-preview-output'))
  await page.waitForTimeout(1500)
  // fetch() is async: the output message is posted before it settles, so the
  // CSP violation shows up in the console instead.
  return cspViolations.some((v) => /connect-src|example\.com/.test(v)) ? 'ok (fetch refused by CSP)' : 'no violation seen'
})

await check('artifact-polyfills', async () => {
  await page.evaluate((r) => window.embed('allow-scripts allow-forms allow-modals allow-popups', r), {
    type: 'tinfoil-sandbox-run', kind: 'artifact', instanceId: 'a1',
    html: '<!doctype html><html><head><script>localStorage.setItem("k","v")</script></head><body><div id=o></div><script>document.getElementById("o").textContent="stored:"+localStorage.getItem("k")</script></body></html>',
  })
  await page.waitForFunction(() => true)
  const f = await page.waitForFunction(() => document.querySelector('iframe')).then(() => nested())
  await f.waitForFunction(() => document.getElementById('o')?.textContent)
  const text = await f.evaluate(() => document.getElementById('o').textContent)
  const origin = await f.evaluate(() => { try { return window.origin } catch { return 'n/a' } })
  return text === 'stored:v' && origin === 'null' ? 'ok (opaque origin, storage shimmed)' : `bad text=${text} origin=${origin}`
})

await check('artifact-images-use-parent-bytes-without-network', async () => {
  let directRequests = 0
  const dataURL = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 2; canvas.height = 3
    canvas.getContext('2d').fillRect(0, 0, 2, 3)
    return window.imageReplyData = canvas.toDataURL()
  })
  await page.route('https://image-leak.example/**', async (route) => {
    directRequests++
    await route.fulfill({body: Buffer.from(dataURL.split(',')[1], 'base64'), contentType: 'image/png'})
  })
  await page.evaluate((run) => window.embed('allow-scripts', run), {
    type: 'tinfoil-sandbox-run', kind: 'artifact', instanceId: 'private-images',
    html: '<img id="photo" src="https://image-leak.example/photo.png" srcset="https://image-leak.example/large.png 2x">' +
      '<svg xmlns="http://www.w3.org/2000/svg"><image id="vector" xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="https://image-leak.example/photo.png" width="2" height="3"/></svg>',
  })
  await waitFor(() => window.received.some((m) => m.type === 'tinfoil-sandbox-image-request'))
  const frame = nested()
  await frame.waitForFunction(() => document.getElementById('photo')?.naturalWidth === 2)
  const source = await frame.evaluate(() => document.getElementById('photo').getAttribute('src'))
  const vectorSource = await frame.evaluate(() => document.getElementById('vector').getAttribute('href'))
  const requests = (await page.evaluate(() => window.received)).filter((m) => m.type === 'tinfoil-sandbox-image-request')
  return directRequests === 0 && source === dataURL && vectorSource === dataURL && requests.length === 1 && requests[0].url === 'https://image-leak.example/photo.png'
    ? 'ok (image rendered from parent bytes with no direct request)'
    : 'bad ' + JSON.stringify({directRequests, source, requests})
})

await check('artifact-dynamic-images-and-network-alternatives', async () => {
  let directRequests = 0
  await page.route('https://alternate-leak.example/**', async (route) => {
    directRequests++
    await route.fulfill({body: '', status: 200})
  })
  await page.evaluate((run) => window.embed('allow-scripts', run), {
    type: 'tinfoil-sandbox-run', kind: 'artifact', instanceId: 'dynamic-images',
    html: '<div style="width:20px;height:20px;background-image:url(https://alternate-leak.example/background.png)"></div>' +
      '<iframe src="https://alternate-leak.example/frame"></iframe>' +
      '<iframe srcdoc="&lt;img src=&quot;https://alternate-leak.example/child.png&quot;&gt;"></iframe>' +
      '<iframe src="data:text/html,%3Cimg%20src%3D%22https%3A%2F%2Falternate-leak.example%2Fdata.png%22%3E"></iframe>' +
      '<video src="https://alternate-leak.example/movie" preload="auto"></video>' +
      '<script>const image=new Image();image.id="dynamic";image.src="https://alternate-leak.example/image.png";document.body.append(image);' +
      'const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");const vector=document.createElementNS(svg.namespaceURI,"image");vector.id="dynamic-vector";svg.append(vector);document.body.append(svg);' +
      'queueMicrotask(()=>vector.setAttributeNS("http://www.w3.org/1999/xlink","alternate:href","https://alternate-leak.example/vector.png"));</script>',
  })
  await waitFor(() => window.received.some((m) => m.type === 'tinfoil-sandbox-image-request'))
  const frame = nested()
  await frame.waitForFunction(() => document.getElementById('dynamic')?.naturalWidth === 2)
  await frame.waitForFunction(() => document.getElementById('dynamic-vector')?.getAttribute('href')?.startsWith('data:image/png;base64,'))
  await frame.waitForLoadState('networkidle')
  return directRequests === 0 ? 'ok (dynamic image proxied and alternate network loads blocked)' : 'bad direct requests=' + directRequests
})

const blinkingGIF = 'data:image/gif;base64,R0lGODlhAgACAPAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAFAAAACwAAAAAAgACAAACAoRRACH5BAAUAAAALAAAAAACAAIAgP///wAAAAIChFEAOw=='
const frameTimeoutMs = 3000
for (const kind of ['artifact', 'html']) {
  await check(`${kind}-plays-gif`, async () => {
    const markup = '<img width="40" height="40" src="https://images.example/animation">'
    await page.evaluate(({run, gif}) => {
      window.imageReplyData = gif
      return window.embed('allow-scripts', run)
    }, {run: {type: 'tinfoil-sandbox-run', kind, instanceId: kind, [kind === 'html' ? 'code' : 'html']: markup}, gif: blinkingGIF})
    await waitFor(() => window.received.some((m) => m.type === 'tinfoil-sandbox-image-request'))
    const image = nested().locator('img[src^="data:"]')
    await image.waitFor({timeout: frameTimeoutMs})
    await image.evaluate((img) => img.decode())
    if (await image.getAttribute('src') !== blinkingGIF) return 'bad GIF source'
    const first = await image.screenshot()
    const deadline = Date.now() + frameTimeoutMs
    while (Date.now() < deadline) {
      if (!first.equals(await image.screenshot())) return 'ok (GIF changes frames)'
    }
    return 'bad (GIF stayed on one frame)'
  })
}

await check('ready-echoes-nonce-and-repeats', async () => {
  // Attach the listener late: the runner must keep announcing until a run arrives.
  await page.evaluate(() => { document.querySelector('iframe')?.remove(); window.received = []
    const f = document.createElement('iframe'); f.setAttribute('sandbox', 'allow-scripts'); f.src = 'http://localhost:3100/preview#late-nonce'; document.body.appendChild(f) })
  await page.waitForTimeout(1200)
  const got = await waitFor(() => window.received.some((m) => m.type === 'tinfoil-sandbox-ready'))
  const readies = got.filter((m) => m.type === 'tinfoil-sandbox-ready')
  return readies.length >= 2 && readies.every((m) => m.nonce === 'late-nonce') ? 'ok (' + readies.length + ' announcements, nonce echoed)' : 'bad ' + JSON.stringify(readies.slice(0, 3))
})

// Map page: Apple's CDN and the token endpoint are mocked so the protocol is
// verified without network. The fake MapKit records what the page does.
const FAKE_MAPKIT = `(function () { // scoped: a global class named Map would shadow the builtin Playwright itself uses
  window.__mk = { maps: [], token: null }
  class Coordinate { constructor(la, lo) { this.latitude = la; this.longitude = lo } }
  class MarkerAnnotation { constructor(c, o) { this.coordinate = c; this.title = o.title; this.subtitle = o.subtitle } }
  class Map { constructor(el, o) { this.el = el; this.colorScheme = o.colorScheme; this.annotations = []; window.__mk.maps.push(this) }
    addAnnotation(a) { this.annotations.push(a) } removeAnnotations(list) { this.annotations = this.annotations.filter((a) => !list.includes(a)) } showItems() {} destroy() {} }
  Map.ColorSchemes = { Light: 'light', Dark: 'dark', Adaptive: 'adaptive' }
  Map.MapTypes = { Standard: 'standard', Hybrid: 'hybrid', Satellite: 'satellite', MutedStandard: 'muted' }
  class Geocoder { lookup(q, cb) { q.includes('Eiffel') ? cb(null, { results: [] }) : cb(null, { results: [{ coordinate: { latitude: 10, longitude: 20 } }] }) } }
  class Search { search(q, cb) { cb(null, { places: [{ coordinate: { latitude: 48.86, longitude: 2.29 } }] }) } }
  window.mapkit = { init(o) { o.authorizationCallback((t) => { window.__mk.token = t }) }, Map, Coordinate, MarkerAnnotation, Geocoder, Search }
  window[document.currentScript.dataset.callback]()
})()`
await page.route('https://cdn.apple-mapkit.com/**', (r) => r.fulfill({ status: 200, headers: { 'content-type': 'text/javascript', 'access-control-allow-origin': '*' }, body: FAKE_MAPKIT }))
await page.route('https://api.tinfoil.sh/api/mapkit/token', (r) => r.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify({ token: 'test-token', expiresAt: 0 }) }))

await check('map', async () => {
  await page.evaluate(() => { document.querySelector('iframe')?.remove(); window.received = [] })
  await page.evaluate((SANDBOX) => new Promise((resolve) => {
    const f = document.createElement('iframe'); f.name = 'map'; f.setAttribute('sandbox', 'allow-scripts allow-same-origin'); f.src = SANDBOX + '/map#map-nonce'
    const run = { type: 'tinfoil-sandbox-run', kind: 'map', instanceId: 'map1', isDarkMode: false, mapType: 'standard',
      locations: [{ name: 'Office', latitude: 1, longitude: 2 }, { name: 'Paris', address: '1 Rue de Paris' }, { name: 'Eiffel Tower' }] }
    let posted = false
    window.addEventListener('message', (e) => { if (!posted && e.source === f.contentWindow && e.data?.type === 'tinfoil-sandbox-ready' && e.data.nonce === 'map-nonce') { posted = true; f.contentWindow.postMessage(run, '*'); resolve() } })
    document.body.appendChild(f)
  }), SANDBOX)
  const got = await waitFor(() => window.received.some((m) => m.type === 'map-preview-status' && m.status === 'ready'))
  const f = page.frames().find((x) => x.name() === 'map')
  const state = await f.evaluate(() => ({ token: window.__mk.token, maps: window.__mk.maps.length, pins: window.__mk.maps[0].annotations.map((a) => a.title), scheme: window.__mk.maps[0].colorScheme, origin: window.origin }))
  // second run: theme flip, same pins -> no rebuild, scheme updated
  await page.evaluate(() => { const f = document.querySelector('iframe[name=map]'); f.contentWindow.postMessage({ type: 'tinfoil-sandbox-run', kind: 'map', instanceId: 'map1', isDarkMode: true, mapType: 'standard', locations: [{ name: 'Office', latitude: 1, longitude: 2 }, { name: 'Paris', address: '1 Rue de Paris' }, { name: 'Eiffel Tower' }] }, '*') })
  await page.waitForTimeout(400)
  const after = await f.evaluate(() => ({ scheme: window.__mk.maps[0].colorScheme, maps: window.__mk.maps.length }))
  const ok = state.token === 'test-token' && state.maps === 1 && state.pins.length === 3 && state.scheme === 'light' && after.scheme === 'dark' && after.maps === 1 && state.origin === 'http://localhost:3100'
  return ok ? 'ok (token fetched, 3 pins incl. geocoded + searched, theme updated in place)' : 'bad ' + JSON.stringify({ state, after })
})

await check('csp-sandbox-directive', async () => {
  // Opened top-level with no iframe attribute: the header's sandbox directive alone decides.
  const p2 = await browser.newPage()
  await p2.goto(`${SANDBOX}/preview`); const previewOrigin = await p2.evaluate(() => window.origin)
  await p2.goto(`${SANDBOX}/map`); const mapOrigin = await p2.evaluate(() => window.origin)
  await p2.close()
  return previewOrigin === 'null' && mapOrigin === SANDBOX ? 'ok (/preview opaque by header, /map keeps its origin)' : 'bad ' + JSON.stringify({ previewOrigin, mapOrigin })
})

await check('ignores-foreign-sender', async () => {
  await page.evaluate((r) => window.embed('allow-scripts', r), { type: 'tinfoil-sandbox-run', kind: 'js', instanceId: 'j3', code: '"first"' })
  await waitFor(() => window.received.some((m) => m.type === 'js-preview-output'))
  // A message that does not come from window.parent must be dropped: post it from the runner to itself.
  const runnerFrame = page.frames().find((f) => f.parentFrame() === page.mainFrame())
  await runnerFrame.evaluate(() => window.postMessage({ type: 'tinfoil-sandbox-run', kind: 'js', instanceId: 'j4', code: '"evil"' }, '*'))
  await page.waitForTimeout(800)
  const got = await page.evaluate(() => window.received)
  return got.some((m) => m.instanceId === 'j4') ? 'bad: accepted self-posted run' : 'ok'
})

await check('relay-filtered-by-instance', async () => {
  await page.evaluate((r) => window.embed('allow-scripts', r), {
    type: 'tinfoil-sandbox-run', kind: 'artifact', instanceId: 'a2',
    html: '<script>parent.postMessage({type:"x",instanceId:"someone-else"},"*");parent.postMessage({type:"x",instanceId:"a2"},"*")</script>',
  })
  await waitFor(() => window.received.some((m) => m.type === 'x'))
  await page.waitForTimeout(500)
  const got = (await page.evaluate(() => window.received)).filter((m) => m.type === 'x')
  return got.length === 1 && got[0].instanceId === 'a2' ? 'ok (foreign instanceId dropped)' : 'bad ' + JSON.stringify(got)
})

await browser.close(); sandbox.close(); parent.close()
console.log(JSON.stringify(results, null, 2))
const failed = Object.values(results).filter((v) => !String(v).startsWith('ok'))
process.exit(failed.length ? 1 : 0)

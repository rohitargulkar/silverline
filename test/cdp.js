// Tiny Chrome DevTools Protocol client used by the tests to drive the running app.
const fs = require('fs');

async function connect(port = 9333) {
  let pages;
  for (let i = 0; i < 100; i++) {
    try { pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (pages.find((p) => p.type === 'page')) break; } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  const page = pages.find((p) => p.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0; const waiting = new Map(); const logs = [];
  // Node's built-in WebSocket does not keep the process alive by itself: without this, Node quits
  // in the middle of a long step (exit 0, nothing printed) while it waits for the window's answer.
  const alive = setInterval(() => {}, 1000);
  // If the window closes or crashes, fail the waiting steps instead of hanging.
  ws.onclose = () => { clearInterval(alive); for (const [, r] of waiting) r({ error: { message: 'the app window closed' } }); waiting.clear(); };
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id); }
    if (d.method === 'Runtime.consoleAPICalled') logs.push(d.params.args.map((a) => a.value ?? a.description).join(' '));
    if (d.method === 'Runtime.exceptionThrown') logs.push('EXCEPTION ' + (d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text));
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await send('Runtime.enable');
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.error) throw new Error(r.error.message);
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  const screenshot = async (file) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(r.result.data, 'base64')); };
  const key = async (k, opts = {}) => {
    const mods = (opts.meta ? 4 : 0) | (opts.shift ? 8 : 0) | (opts.alt ? 1 : 0);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k.length === 1 ? k : undefined, modifiers: mods });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, modifiers: mods });
  };
  const mouse = async (type, x, y, opts = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...opts });
  const waitFor = async (expr, ms = 20000) => {
    const t = Date.now();
    while (Date.now() - t < ms) { if (await evaluate(expr)) return true; await new Promise((r) => setTimeout(r, 150)); }
    throw new Error('timed out waiting for ' + expr);
  };
  return { send, evaluate, screenshot, key, mouse, waitFor, logs, close: () => { clearInterval(alive); ws.close(); } };
}
module.exports = { connect };

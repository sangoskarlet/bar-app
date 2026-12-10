// =====================================================================
//  СКРИНШОТЫ ЖИВЫХ ЛИСТОВ «Тара бутылок» И «Ёмкости (банки, гастро)»
//
//  Таблица опубликована «по ссылке» (просмотр), поэтому headless Chrome
//  открывает её без входа в Google. Скрипт делает два снимка настоящего
//  листа Google Таблиц:
//    docs/tara/21-sheet-tara-bottle-live.png
//    docs/containers/09-sheet-containers-live.png
//
//  Запуск: node tools/screenshot-live-sheets.mjs
//  Требует установленный Chrome (CHROME_PATH, по умолчанию стандартный путь).
// =====================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPREADSHEET_ID = '1Vde5OWYoyY_3uGRmwzeoYdJZNzmMXKI-YDCm8XZ7JD8';
const TARE_GID = '693825141';
const CONTAINERS_GID = '1646531855';
const PORT = Number(process.env.CDP_PORT || 9341);
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const VIEW = { width: 1400, height: 900 };

const sleep = ms => new Promise(r => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }
      }, 60000);
    });
  }
}

async function launchChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-live-chrome-'));
  const args = [
    '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
    '--disable-extensions', '--disable-background-networking', '--disable-breakpad',
    '--force-device-scale-factor=1',
    '--window-size=' + VIEW.width + ',' + VIEW.height, 'about:blank',
  ];
  const proc = spawn(CHROME, args, { stdio: 'ignore' });
  proc.on('error', e => { console.error('Не удалось запустить Chrome:', e.message); process.exit(1); });
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch('http://127.0.0.1:' + PORT + '/json/version');
      const j = await res.json();
      return { proc, profile, wsUrl: j.webSocketDebuggerUrl };
    } catch (e) { await sleep(250); }
  }
  throw new Error('Chrome не поднялся на порту ' + PORT);
}

async function main() {
  const { proc, profile, wsUrl } = await launchChrome();
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  const cdp = new CDP(ws);
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => cdp.send(method, params, sessionId);

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: VIEW.width, height: VIEW.height, deviceScaleFactor: 1, mobile: false,
  });

  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('JS: ' + (r.exceptionDetails.text || ''));
    return r.result ? r.result.value : undefined;
  };
  const waitFor = async (expression, timeout, label) => {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await evaluate('(() => { try { return !!(' + expression + '); } catch (e) { return false; } })()')) return true;
      await sleep(250);
    }
    throw new Error('Не дождались: ' + label);
  };

  async function shoot(gid, tabName, file) {
    const url = 'https://docs.google.com/spreadsheets/d/' + SPREADSHEET_ID +
      '/view?gid=' + gid + '&rm=minimal';
    await send('Page.navigate', { url });
    await waitFor('document.readyState === "complete"', 30000, 'загрузка листа');
    // Сетка Google Таблиц рисуется на canvas: текста ячеек в DOM нет, зато
    // подписи вкладок есть. Ждём нужную вкладку и даём сетке дорисоваться.
    await waitFor('document.body.innerText.includes(' + JSON.stringify(tabName) + ')', 45000,
      'вкладка «' + tabName + '»');
    await sleep(5000);
    const title = await evaluate('document.title');
    console.log('— ' + file + ' title=' + JSON.stringify(title));
    const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const out = path.join(ROOT, file);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(data, 'base64'));
    console.log('✓ ' + file);
  }

  try {
    await shoot(TARE_GID, 'Тара бутылок', 'docs/tara/21-sheet-tara-bottle-live.png');
    await shoot(CONTAINERS_GID, 'Ёмкости (банки, гастро)', 'docs/containers/09-sheet-containers-live.png');
  } finally {
    try { ws.close(); } catch (e) { /* уже */ }
    try { proc.kill(); } catch (e) { /* уже */ }
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) { /* профиль */ }
  }
}

main().catch(e => { console.error(e && e.stack || e); process.exit(1); });

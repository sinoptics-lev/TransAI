import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function waitFor(fn) {
  let last;
  for (let i = 0; i < 150; i++) {
    try { const result = await fn(); if (result) return result; } catch (e) { last = e; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw last || new Error('Timed out waiting for browser/server');
}

test('project passport shows database status', async t => {
  const port = await freePort(), debugPort = await freePort();
  const profile = mkdtempSync(join(process.env.TMPDIR || process.env.TEMP, 'passport-browser-'));
  const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'ignore' });
  const chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let socket;
  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/tests/passport-status.html`)).ok);
    const tabs = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).filter(x => x.type === 'page'));
    socket = new WebSocket(tabs[0].webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let id = 0;
    const pending = new Map();
    socket.onmessage = event => { const m = JSON.parse(event.data); if (m.id && pending.has(m.id)) { const [resolve, reject] = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); } };
    const cdp = (method, params = {}) => new Promise((resolve, reject) => { const key = ++id; pending.set(key, [resolve, reject]); socket.send(JSON.stringify({ id: key, method, params })); });
    const evaluate = async expression => { const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw new Error(result.exceptionDetails.text); return result.result.value; };
    const open = async (entry, status, width = 1000, reload = false, startDate = '') => {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
      const query = `?entry=${entry}&status=${status}&reload=${reload ? 1 : 0}&startDate=${encodeURIComponent(startDate)}`;
      await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/tests/passport-status.html${query}` });
      const selector = entry === 'table' ? 'tbody tr' : '.cursor-pointer.transition-all';
      await waitFor(() => evaluate(`location.search === ${JSON.stringify(query)} && document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(selector)})`));
      if (reload) {
        const before = await evaluate('document.body.dataset.fixtureReady');
        await cdp('Page.reload');
        await waitFor(() => evaluate(`document.body.dataset.fixtureReady && document.body.dataset.fixtureReady !== ${JSON.stringify(before)} && !!document.querySelector(${JSON.stringify(selector)})`));
      }
      const clicked = await evaluate(`(() => {
        if (${JSON.stringify(entry)} === 'table') { document.querySelector('tbody tr').click(); return true; }
        const headingText = ${JSON.stringify(entry)} === 'profit' ? 'Топ-5 самых эффективных' : 'Топ-5 убыточных';
        const heading = [...document.querySelectorAll('h3')].find(el => el.textContent.includes(headingText));
        const row = heading?.parentElement?.querySelector('.cursor-pointer.transition-all');
        if (!row) return false;
        row.click(); return true;
      })()`);
      assert.equal(clicked, true, 'entry point found');
      await waitFor(() => evaluate(`!!document.querySelector('.analytics-modal')`));
    };
    const statusText = async () => evaluate(`(() => { const modal = document.querySelector('.analytics-modal'); const label = [...modal.querySelectorAll('div')].find(el => el.textContent === 'Статус проекта'); return label?.nextElementSibling?.textContent ?? null; })()`);
    for (const timezone of ['Pacific/Honolulu', 'Pacific/Kiritimati']) {
      await cdp('Emulation.setTimezoneOverride', { timezoneId: timezone });
      for (const entry of ['table', 'profit', 'loss']) {
        for (const [value, expected] of [['46056', '03.02.2026'], ['46056.75', '03.02.2026'], ['60', '60'], ['2958466', '2958466'], ['2026-02-03T23:30:00Z', '03.02.2026'], ['2026-02-03garbage', '2026-02-03garbage'], ['2026', '2026'], ['04.02.2030', '04.02.2030'], ['', '—'], ['XLSX1900', '03.02.2026'], ['XLSX1904', '04.02.2030'], ['XLSX1904TEXT', '04.02.2030']]) {
          await t.test(`${timezone} ${entry}: start date ${value || 'empty'} after snapshot reload`, async () => {
            await open(entry, 'normal', 1000, true, value);
            const text = await evaluate(`(() => { const modal = document.querySelector('.analytics-modal'); const label = [...modal.querySelectorAll('div')].find(el => el.textContent === 'Дата начала'); return label?.nextElementSibling?.textContent ?? null; })()`);
            assert.equal(text, expected);
          });
        }
      }
    }
    await cdp('Emulation.setTimezoneOverride', { timezoneId: '' });
    await t.test('project list displays DB status instead of RM status', async () => {
      await open('table', 'normal');
      assert.equal(await statusText(), 'В работе');
    });
    await t.test('profitable ranking opens the selected DB status', async () => {
      await open('profit', 'normal');
      assert.equal(await statusText(), 'В работе');
    });
    await t.test('loss ranking opens the selected DB status', async () => {
      await open('loss', 'normal');
      assert.equal(await statusText(), 'Реализовано');
    });
    for (const entry of ['table', 'profit', 'loss']) {
      for (const status of ['missing', 'empty', 'blank']) {
        await t.test(`${entry}: ${status} status never falls back to RM`, async () => {
          await open(entry, status);
          assert.equal(await statusText(), 'Не указан');
        });
      }
      await t.test(`${entry}: saved DB status after dashboard reload`, async () => {
        await open(entry, 'normal', 1000, true);
        assert.equal(await statusText(), entry === 'loss' ? 'Реализовано' : 'В работе');
      });
      await t.test(`${entry}: original nonblank status is preserved`, async () => {
        await open(entry, 'padded');
        assert.equal(await statusText(), '  В работе  ');
      });
      for (const width of [320, 360, 1000]) {
        await t.test(`${entry}: long status wraps at ${width}px`, async () => {
          await open(entry, 'long', width);
          assert.equal(await statusText(), 'ДлинныйСтатусБезПробелов'.repeat(20));
          const layout = await evaluate(`(async () => {
            await new Promise(resolve => setTimeout(resolve, 350));
            const modal = document.querySelector('.analytics-modal');
            const label = [...modal.querySelectorAll('div')].find(el => el.textContent === 'Статус проекта');
            const category = [...modal.querySelectorAll('div')].find(el => el.textContent === 'Категория эффективности');
            const value = label.nextElementSibling;
            const rect = value.getBoundingClientRect(), labelRect = label.getBoundingClientRect(), categoryRect = category.getBoundingClientRect();
            return { overflow: value.scrollWidth - value.clientWidth, modalOverflow: modal.scrollWidth - modal.clientWidth, overflowing: [...modal.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > modal.getBoundingClientRect().right + 1).map(el => ({ tag: el.tagName, text: el.textContent.slice(0, 35), class: el.className?.baseVal ?? el.className })).slice(0, 12), wraps: rect.height > parseFloat(getComputedStyle(value).lineHeight) * 1.5, statusX: labelRect.x, statusY: labelRect.y, categoryX: categoryRect.x, categoryY: categoryRect.y };
          })()`);
          assert.ok(layout.overflow <= 1, JSON.stringify(layout));
          assert.ok(layout.modalOverflow <= 1, JSON.stringify(layout));
          assert.ok(layout.wraps, JSON.stringify(layout));
          if (width >= 640) {
            assert.ok(layout.statusX > layout.categoryX && Math.abs(layout.statusY - layout.categoryY) < 2, JSON.stringify(layout));
          } else {
            assert.ok(layout.statusY > layout.categoryY, JSON.stringify(layout));
          }
        });
      }
    }
  } finally {
    socket?.close();
    vite.kill(); chrome.kill();
    await new Promise(resolve => setTimeout(resolve, 500));
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
});

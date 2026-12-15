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
    try { const result = await fn(); if (result) return result; } catch (error) { last = error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw last || new Error('Timed out waiting for browser/server');
}

test('KPI cards align in each responsive row without losing content or behavior', async t => {
  const port = await freePort(), debugPort = await freePort();
  const profile = mkdtempSync(join(process.env.TMPDIR || process.env.TEMP, 'kpi-browser-'));
  const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'ignore' });
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let socket;
  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/tests/kpi-alignment.html`)).ok);
    const tabs = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).filter(x => x.type === 'page'));
    socket = new WebSocket(tabs[0].webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let id = 0;
    const pending = new Map();
    socket.onmessage = event => { const message = JSON.parse(event.data); if (message.id && pending.has(message.id)) { const [resolve, reject] = pending.get(message.id); pending.delete(message.id); message.error ? reject(new Error(message.error.message)) : resolve(message.result); } };
    const cdp = (method, params = {}) => new Promise((resolve, reject) => { const key = ++id; pending.set(key, [resolve, reject]); socket.send(JSON.stringify({ id: key, method, params })); });
    const evaluate = async expression => { const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text); return result.result.value; };
    await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/tests/kpi-alignment.html` });
    await waitFor(() => evaluate("document.readyState === 'complete' && document.querySelectorAll('main > div > div').length === 5"));
    await evaluate('(async () => { await document.fonts.ready; await new Promise(resolve => setTimeout(resolve, 1400)); })()');

    for (const [width, fontSize, columns] of [[1600, 16, 5], [800, 16, 3], [500, 16, 2], [360, 16, 2], [1600, 24, 5], [800, 24, 3], [500, 24, 2]]) {
      await t.test(`${width}px viewport, ${fontSize}px root font, ${columns} columns`, async () => {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
        await cdp('Emulation.setDeviceMetricsOverride', { width, height: 1200, deviceScaleFactor: 1, mobile: false });
        await evaluate(`document.documentElement.style.fontSize = '${fontSize}px'`);
        await evaluate('(async () => { await document.fonts.ready; await new Promise(resolve => setTimeout(resolve, 400)); })()');
        const cards = await evaluate(`(() => {
          const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, height: r.height }; };
          return [...document.querySelector('main > div').children].map(card => {
            const [strip, label, value, delta] = card.children;
            return { card: rect(card), label: rect(label), value: rect(value), delta: rect(delta),
              labelText: label.textContent, valueText: value.textContent, deltaText: delta.textContent,
              color: getComputedStyle(strip).backgroundColor,
              overflow: [label, value, delta].map(el => ({ x: el.scrollWidth - el.clientWidth, y: el.scrollHeight - el.clientHeight })) };
          });
        })()`);
        assert.equal(cards.length, 5);
        const rows = [];
        for (const card of cards) {
          let row = rows.find(r => Math.abs(r[0].card.y - card.card.y) <= 1);
          if (!row) rows.push(row = []);
          row.push(card);
          for (const [index, area] of [card.label, card.value, card.delta].entries()) {
            assert.ok(area.x >= card.card.x - 1 && area.right <= card.card.right + 1 && area.y >= card.card.y - 1 && area.bottom <= card.card.bottom + 1, `text area ${index} outside card: ${JSON.stringify(card)}`);
            assert.ok(card.overflow[index].x <= 1 && card.overflow[index].y <= 1, `text area ${index} overflow: ${JSON.stringify(card)}`);
          }
          assert.ok(card.label.bottom <= card.value.y + 1 && card.value.bottom <= card.delta.y + 1, `overlapping text: ${JSON.stringify(card)}`);
        }
        assert.equal(rows[0].length, columns, JSON.stringify(rows));
        assert.equal(rows.length, Math.ceil(5 / columns));
        for (const row of rows) {
          for (const field of ['value', 'delta']) {
            const ys = row.map(card => card[field].y);
            assert.ok(Math.max(...ys) - Math.min(...ys) <= 1, `${field} misaligned in row: ${JSON.stringify(row)}`);
          }
          for (let i = 1; i < row.length; i++) assert.ok(row[i - 1].card.right <= row[i].card.x + 1, 'cards overlap horizontally');
        }
        for (let i = 1; i < rows.length; i++) assert.ok(Math.max(...rows[i - 1].map(c => c.card.bottom)) <= rows[i][0].card.y + 1, 'cards overlap vertically');
        assert.deepEqual(cards.map(card => card.color), ['rgb(224, 36, 36)', 'rgb(245, 158, 11)', 'rgb(14, 159, 110)', 'rgb(63, 131, 248)', 'rgb(124, 58, 237)']);
      });
    }
    await t.test('values, filter and economic effect tooltip remain intact', async () => {
      await cdp('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1200, deviceScaleFactor: 1, mobile: false });
      await evaluate("document.documentElement.style.fontSize = '16px'");
      const texts = () => evaluate("[...document.querySelector('main > div').children].map(card => [...card.children].slice(1, 4).map(el => el.textContent))");
      assert.deepEqual(await texts(), [
        ['План сокращения', '24,6', 'человек'], ['Высвобождение трудозатрат', '40,5', 'человек (заявлено)'],
        ['Фин. эффект от сокращения', '83,6', 'млн руб. (сокр. × 3,4)'], ['Фин. эффект высвобождения', '54,1', 'млн руб. (высв. × 3,4)'],
        ['Экономический эффект', '9,5', 'млн руб. (2 проекта)'],
      ]);
      const box = await evaluate("(() => { const r = document.querySelector('main > div').lastElementChild.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', ...box });
      await waitFor(() => evaluate("!!document.querySelector('.kpi-tooltip')"));
      const tooltip = await evaluate("document.querySelector('.kpi-tooltip').textContent");
      for (const text of ['По типам эффектов:', 'Экономия (1)', '7,5 млн руб.', 'Доход (1)', '2,0 млн руб.', 'Итого (2)', '9,5 млн руб.']) assert.ok(tooltip.includes(text), tooltip);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
      await waitFor(() => evaluate("!document.querySelector('.kpi-tooltip')"));
      await evaluate("document.querySelector('#filter').click()");
      await waitFor(() => evaluate("document.querySelector('main > div').lastElementChild.textContent.includes('7,5')"));
      assert.deepEqual(await texts(), [
        ['План сокращения', '12,3', 'человек'], ['Высвобождение трудозатрат', '20,25', 'человек (заявлено)'],
        ['Фин. эффект от сокращения', '41,8', 'млн руб. (сокр. × 3,4)'], ['Фин. эффект высвобождения', '27,0', 'млн руб. (высв. × 3,4)'],
        ['Экономический эффект', '7,5', 'млн руб. (1 проект)'],
      ]);
    });
  } finally {
    socket?.close(); vite.kill(); chrome.kill();
    await new Promise(resolve => setTimeout(resolve, 500));
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
});

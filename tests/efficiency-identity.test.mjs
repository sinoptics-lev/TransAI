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

test('duplicate names open the selected passport in both efficiency rankings', async t => {
  const port = await freePort(), debugPort = await freePort();
  const profile = mkdtempSync(join(process.env.TMPDIR || process.env.TEMP, 'efficiency-identity-'));
  const vite = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'ignore' });
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let socket;
  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/tests/efficiency-identity.html`)).ok);
    const tabs = await waitFor(async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).filter(x => x.type === 'page'));
    socket = new WebSocket(tabs[0].webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    let id = 0;
    const pending = new Map();
    socket.onmessage = event => { const m = JSON.parse(event.data); if (m.id && pending.has(m.id)) { const [resolve, reject] = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); } };
    const cdp = (method, params = {}) => new Promise((resolve, reject) => { const key = ++id; pending.set(key, [resolve, reject]); socket.send(JSON.stringify({ id: key, method, params })); });
    const evaluate = async expression => { const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (result.exceptionDetails) throw new Error(result.exceptionDetails.text); return result.result.value; };
    const projects = [
      { dept: 'Ведомство А', status: 'В работе', delta: '+130 млн руб.', link: '/issues/41', labor: '5 чел.' },
      { dept: 'Ведомство Б', status: 'Реализовано', delta: '-40 млн руб.', link: '/issues/42', labor: '9 чел.' },
    ];
    for (const ranking of ['Топ-5 самых эффективных', 'Топ-5 убыточных']) {
      for (const recompute of [false, true]) {
        for (const project of projects) {
          await t.test(`${ranking}: ${project.dept}, пересчет=${recompute}`, async () => {
            const url = `http://127.0.0.1:${port}/tests/efficiency-identity.html?case=${encodeURIComponent(`${ranking}-${recompute}-${project.dept}`)}`;
            await cdp('Page.navigate', { url });
            await waitFor(() => evaluate(`location.href === ${JSON.stringify(url)} && !![...document.querySelectorAll('h3')].find(x => x.textContent.includes(${JSON.stringify(ranking)}))`));
            if (recompute) {
              await evaluate(`[...document.querySelectorAll('button')].find(x => x.textContent === 'Пересчитать').click()`);
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            const rowTexts = await evaluate(`(() => {
              const heading = [...document.querySelectorAll('h3')].find(x => x.textContent.includes(${JSON.stringify(ranking)}));
              const rows = [...heading.parentElement.querySelectorAll('.cursor-pointer.transition-all')];
              const row = rows.find(x => x.textContent.includes(${JSON.stringify(project.dept)}));
              row?.click(); return rows.map(x => x.textContent);
            })()`);
            assert.equal(rowTexts.length, 2, 'both same-name projects are listed');
            assert.ok(rowTexts.some(x => x.includes(project.dept)), 'selected row exists');
            await waitFor(() => evaluate('!!document.querySelector(".analytics-modal")'));
            const actual = await evaluate(`(() => {
              const modal = document.querySelector('.analytics-modal');
              const field = name => [...modal.querySelectorAll('div')].find(x => x.textContent === name)?.nextElementSibling?.textContent;
              return { dept: field('Ведомство'), status: field('Статус проекта'), delta: field('Экономическая дельта'), labor: field('Высвобождение трудозатрат'), link: modal.querySelector('a')?.getAttribute('href') };
            })()`);
            assert.deepEqual(actual, project);
          });
        }
      }
    }
  } finally {
    socket?.close(); vite.kill(); chrome.kill();
    await new Promise(resolve => setTimeout(resolve, 500));
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  }
});

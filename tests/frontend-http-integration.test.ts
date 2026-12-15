import { DOMParser } from '@xmldom/xmldom';
(globalThis as any).DOMParser = DOMParser;
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import * as XLSX from 'xlsx';
import { synchronizeImport } from '../src/hooks/useXLSXParser';
import { apiProjectToFrontend, fetchProjects, uploadProjects } from '../src/lib/api';
import { loadDashboardSnapshot } from '../src/hooks/useDashboardData';

class MemoryReader {
  result: ArrayBuffer | null = null;
  onload: ((event: { target: MemoryReader }) => void) | null = null;
  onerror: (() => void) | null = null;
  readAsArrayBuffer(file: File) { file.arrayBuffer().then(data => { this.result = data; this.onload?.({ target: this }); }).catch(() => this.onerror?.()); }
}
(globalThis as any).FileReader = MemoryReader;
function workbook(rows: unknown[][], date1904 = false): File {
  const wb = XLSX.utils.book_new();
  wb.Workbook = { WBProps: { date1904 } };
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], 'fixture.xlsx');
}
const setup = `
$root=$argv[1]; $db=$argv[2]; $mode=$argv[3];
$expected=realpath($root.'/transai-isolated-db');
if (!$expected || !preg_match('/^transai_test_[a-f0-9]+$/', $db)) throw new Exception('Invalid isolation');
$p=new PDO('mysql:host=127.0.0.1;port=33489;charset=utf8mb4','root','',[PDO::ATTR_ERRMODE=>PDO::ERRMODE_EXCEPTION]);
$info=$p->query('SELECT @@port AS port, @@datadir AS datadir')->fetch(PDO::FETCH_ASSOC);
if ((int)$info['port']!==33489 || realpath($info['datadir'])!==$expected) throw new Exception('Wrong database server');
if ($mode==='cleanup') { $p->exec("DROP DATABASE IF EXISTS \u0060$db\u0060"); exit; }
if ($mode==='check') { $p->exec("USE \u0060$db\u0060"); $row=$p->query('SELECT tags, non_material_effect FROM projects WHERE rm_id=42')->fetch(PDO::FETCH_ASSOC); if ($row['tags']!=='keep' || $row['non_material_effect']!=='historic effect') throw new Exception('Enrichment lost'); exit; }
try {
$p->exec("CREATE DATABASE \u0060$db\u0060 CHARACTER SET utf8mb4"); $p->exec("USE \u0060$db\u0060");
$schema=file_get_contents($argv[4]); $schema=preg_replace('/CREATE DATABASE IF NOT EXISTS.*?;\\s*USE trans_ai_bd;/s','',$schema);
foreach (explode(';',$schema) as $sql) if (trim($sql)!=='') $p->exec($sql);
$p->exec("INSERT INTO projects (rm_id,name,department,tags,non_material_effect) VALUES (42,'old','dept','keep','historic effect')");
} catch (Throwable $e) { $p->exec("DROP DATABASE IF EXISTS \u0060$db\u0060"); throw $e; }
`;
function php(args: string[]) {
  const r = spawnSync('php', ['-r', setup, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
}
async function freePort(): Promise<number> {
  return new Promise((res, rej) => { const server = createServer(); server.on('error', rej); server.listen(0, '127.0.0.1', () => { const address = server.address(); if (!address || typeof address === 'string') return rej(new Error('no port')); const port = address.port; server.close(() => res(port)); }); });
}

test('frontend books → capability → real HTTP snapshot → server readback on isolated MariaDB', { skip: process.env.TRANSAI_ISOLATED_INTEGRATION !== '1' }, async () => {
  const root = process.env.TMPDIR;
  assert.ok(root && resolve(root).includes('hermes'), 'TMPDIR must point to Hermes scratch');
  const temp = mkdtempSync(join(root, 'transai-frontend-'));
  const db = `transai_test_${Buffer.from(temp).toString('hex').slice(-24)}`;
  let created = false;
  let server: ReturnType<typeof spawn> | undefined;
  const realFetch = globalThis.fetch;
  try {
    php([root, db, 'setup', resolve('api/schema.sql')]); created = true;
    const api = join(temp, 'api'); mkdirSync(api);
    copyFileSync('api/upload.php', join(api, 'upload.php'));
    copyFileSync('api/projects.php', join(api, 'projects.php'));
    writeFileSync(join(api, 'ping.php'), '<?php header("Content-Type: application/json"); echo "{\\"ok\\":true}";');
    writeFileSync(join(api, 'config.php'), `<?php
function getDbConnection() { return new PDO('mysql:host=127.0.0.1;port=33489;dbname=${db};charset=utf8mb4','root','',[PDO::ATTR_ERRMODE=>PDO::ERRMODE_EXCEPTION,PDO::ATTR_DEFAULT_FETCH_MODE=>PDO::FETCH_ASSOC,PDO::ATTR_EMULATE_PREPARES=>false]); }
function errorResponse($message,$status) { http_response_code($status); header('Content-Type: application/json'); echo json_encode(['ok'=>false,'error'=>$message]); exit; }
function successResponse($data) { header('Content-Type: application/json'); echo json_encode(array_merge(['ok'=>true],$data)); exit; }`);
    const port = await freePort();
    server = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', temp], { stdio: 'ignore' });
    let ready = false;
    for (let i = 0; i < 50 && !ready; i++) { try { ready = (await realFetch(`http://127.0.0.1:${port}/api/ping.php`)).ok; } catch { await new Promise(r => setTimeout(r, 100)); } }
    assert.ok(ready, 'isolated PHP server did not start');
    const calls: string[] = []; let wire: any;
    globalThis.fetch = async (url, init) => {
      const target = new URL(String(url), `http://127.0.0.1:${port}/`).href;
      assert.equal(new URL(target).origin, `http://127.0.0.1:${port}`);
      calls.push(`${init?.method} ${new URL(target).pathname}${new URL(target).search}`);
      if (init?.method === 'POST') wire = JSON.parse(String(init.body));
      return realFetch(target, init);
    };
    const rm = workbook([['*','#','Проект','Трекер','ЦИО проекта','Тема','Статус','Дата начала','Срок завершения','Эффекты','ФОТ','ЦОД','Прямые','Мингос','Создано','Обновлено'], ['',42,'Updated','','Dept','Topic','','46056','','',0,0,0,'','','']], true);
    const dbFile = workbook([['Порядковый номер','Проект','Заявлено к высвобождению всего','Факт высвобождения трудозатрат всего','сокращение план','сокращение факт','Срок реализации','Затраты','Статус','Ответственный','Ведомство','Руководство','Дата сокращения','ID задачи','Высвобождение прочее'], [1,'',7.23,6.78,0,0,'',0,'','','','','',42,0]]);
    let applied: any[] = [];
    const result = await synchronizeImport(rm, dbFile, undefined, {
      upload: (projects, ai) => uploadProjects(projects, {}, ai),
      read: async () => { const response = await fetchProjects(); if (!response.ok) throw new Error(response.error); return response.projects.map(p => apiProjectToFrontend({ ...p, aiAnalysis: response.aiData[p.rmId] })); },
      apply: projects => { applied = projects; },
    });
    assert.equal(result.error, undefined, result.error);
    assert.equal(Object.hasOwn(wire.projects[0], 'nonMaterialEffect'), false);
    assert.equal(Object.hasOwn(wire.projects[0], 'tags'), false);
    assert.equal(applied[0].nonMaterialEffect, 'historic effect');
    assert.equal(applied[0].tags, 'keep', 'snapshot readback retains tags on the frontend');
    const reloaded = await loadDashboardSnapshot(fetchProjects, null, async () => { throw new Error('unexpected fallback'); });
    assert.equal(reloaded.source, 'server');
    assert.equal(reloaded.projects[0].tags, 'keep', 'dashboard reload retains tags on the frontend');
    assert.equal(wire.projects[0].startDate, '04.02.2030');
    assert.equal(applied[0].startDate, '04.02.2030');
    assert.equal(reloaded.projects[0].startDate, '04.02.2030');
    assert.equal(applied[0].name, 'Updated');
    assert.equal(applied[0].laborClaimed, 7.23);
    assert.equal(applied[0].laborRelease, 6.78);
    assert.deepEqual(calls.slice(0, 2), ['GET /api/upload.php?capabilities=1', 'POST /api/upload.php']);
    php([root, db, 'check']);
  } finally {
    globalThis.fetch = realFetch;
    if (server) server.kill();
    if (created) php([root, db, 'cleanup']);
    rmSync(temp, { recursive: true, force: true });
  }
});

import { DOMParser } from '@xmldom/xmldom';
(globalThis as any).DOMParser = DOMParser;
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import * as XLSX from 'xlsx';
import { parseTwoXLSX, synchronizeImport } from '../src/hooks/useXLSXParser';
import { apiProjectToFrontend, uploadProjects, validateSingleFile } from '../src/lib/api';
import * as dashboard from '../src/hooks/useDashboardData';
import * as api from '../src/lib/api';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FileUploader } from '../src/components/FileUploader';
import * as dynamics from '../src/sections/DynamicsChart';


class MemoryReader {
  result: ArrayBuffer | null = null;
  onload: ((event: { target: MemoryReader }) => void) | null = null;
  onerror: (() => void) | null = null;
  readAsArrayBuffer(file: File) { file.arrayBuffer().then(data => { this.result = data; this.onload?.({ target: this }); }).catch(() => this.onerror?.()); }
}
(globalThis as any).FileReader = MemoryReader;
function workbook(rows: unknown[][]): File {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], 'fixture.xlsx');
}
const rmHeaders = ['*', '#', 'Проект', 'Трекер', 'ЦИО проекта', 'Тема', 'Статус', 'Дата начала', 'Срок завершения', 'Эффекты', 'ФОТ разработчиков, тыс.руб.', 'Затраты на ЦОД, тыс.руб.', 'Прямые затраты', 'Реализовано Мингосуправления', 'Создано', 'Обновлено'];
const dbHeaders = ['Порядковый номер', 'Наименование проекта', 'Заявлено к высвобождению всего', 'Факт высвобождения трудозатрат всего', 'Физическое сокращение план', 'Физическое сокращение факт', 'Срок реализации', 'Затраты, тыс. руб.', 'Статус', 'Ответственный', 'Ведомство', 'Руководство', 'Дата сокращения', 'ID задачи', '', '', 'Высвобождение Иные ЦИО'];
const rm = () => workbook([rmHeaders, ['', 42, 'Имя', '', 'ЦИО', '', '', '', '', '', 0, 0, 0, '', '2026-02-03', '2026-03-04']]);
const db = (headers = dbHeaders) => workbook([headers, [1, '', 7, 6, 3, 2, '', 1, '', '', '', '', '', 42, '', '', 9]]);

test('распознает точный Проект, Создано, Обновлено и Высвобождение Иные ЦИО', async () => {
  const result = await parseTwoXLSX(rm(), db());
  assert.equal(result.error, null);
  assert.equal(result.projects[0].name, 'Имя');
  assert.equal(result.projects[0].createdDate, '03.02.2026');
  assert.equal(result.projects[0].updatedDate, '04.03.2026');
  assert.equal(result.projects[0].releaseOther, 9);
});

test('проверка обязательных колонок РМ принимает Создано и Обновлено', async () => {
  const parsed = await parseTwoXLSX(rm(), db());
  const result = await synchronizeImport(rm(), db(), undefined, { upload: async () => ({ ok: true, message: 'ok' }), read: async () => parsed.projects, apply: () => {} });
  assert.equal(result.message, 'ok');
});

test('идентификаторы должны иметь однозначные заголовки в B и N', async () => {
  for (const [rmHeader, dbHeader, duplicate] of [['Статус', 'ID задачи', false], ['#', 'Статус', false], ['#', 'ID задачи', true]] as const) {
    const rh = [...rmHeaders]; rh[1] = rmHeader;
    if (duplicate) rh[0] = 'ID';
    const dh = [...dbHeaders]; dh[13] = dbHeader;
    const r = workbook([rh, ['', 42, 'Имя']]);
    const result = await parseTwoXLSX(r, db(dh));
    assert.match(result.error ?? '', /заголов|колонк|ID/i);
    assert.deepEqual(result.projects, []);
  }
});

test('C и D сохраняют сотые, не округляясь до десятых', async () => {
  const row = [1, '', 7.23, 6.78, 3, 2, '', 1, '', '', '', '', '', 42, '', '', 9];
  const result = await parseTwoXLSX(rm(), workbook([dbHeaders, row]));
  assert.equal(result.error, null);
  assert.equal(result.projects[0].laborClaimed, 7.23);
  assert.equal(result.projects[0].laborRelease, 6.78);
});


test('некорректные числа и непредставимые сотыми C/D запрещают запись', async () => {
  for (const [column, value] of [[2, 'не число'], [3, 'Infinity'], [2, 1.234], [7, '1abc']] as const) {
    const row: unknown[] = [1, '', 7, 6, 3, 2, '', 1, '', '', '', '', '', 42, '', '', 9];
    row[column] = value;
    let posts = 0;
    const result = await synchronizeImport(rm(), workbook([dbHeaders, row]), undefined, { upload: async () => { posts++; return { ok: true, message: '' }; }, read: async () => [], apply: () => {} });
    assert.match(result.error ?? '', /числ|точност/i);
    assert.equal(posts, 0);
  }
});

test('изменённые имя и C/D не подтверждают сохранение', async () => {
  const parsed = await parseTwoXLSX(rm(), db());
  for (const patch of [{ name: 'Изменено' }, { laborClaimed: 999 }, { laborRelease: 999 }]) {
    let applied = false;
    const result = await synchronizeImport(rm(), db(), undefined, {
      upload: async () => ({ ok: true, message: 'ok' }),
      read: async () => parsed.projects.map(p => ({ ...p, ...patch })),
      apply: () => { applied = true; },
    });
    assert.match(result.error ?? '', /не совпадает/i);
    assert.equal(applied, false);
  }
});

test('даты создания и изменения сохраняют время из источника в VARCHAR', async () => {
  const row = ['', 42, 'Имя', '', 'ЦИО', '', '', '', '', '', 0, 0, 0, '', '2026-02-03 12:34:56', '04.03.2026 18:09'];
  const result = await parseTwoXLSX(workbook([rmHeaders, row]), db());
  assert.equal(result.projects[0].createdDate, '03.02.2026 12:34:56');
  assert.equal(result.projects[0].updatedDate, '04.03.2026 18:09');
});

test('время в числовой дате Excel сохраняется до секунд', async () => {
  const row = ['', 42, 'Имя', '', 'ЦИО', '', '', '', '', '', 0, 0, 0, '', 46056.5, 46056];
  const result = await parseTwoXLSX(workbook([rmHeaders, row]), db());
  assert.match(result.projects[0].createdDate ?? '', / 12:00:00$/);
  assert.doesNotMatch(result.projects[0].updatedDate ?? '', /:/);
});

test('неимпортированный нематериальный эффект отсутствует в запросе и сохраняется из подтверждения', async () => {
  let sent: any[] = [];
  let applied: any[] = [];
  const result = await synchronizeImport(rm(), db(), undefined, {
    upload: async projects => { sent = projects; return { ok: true, message: 'ok' }; },
    read: async () => sent.map(p => ({ ...p, nonMaterialEffect: 'сохранённый эффект', tags: 'ИИ' })),
    apply: projects => { applied = projects; },
  });
  assert.equal(Object.hasOwn(sent[0], 'nonMaterialEffect'), false);
  assert.equal(result.message, 'ok');
  assert.equal(applied[0].nonMaterialEffect, 'сохранённый эффект');
  assert.equal(applied[0].tags, 'ИИ');
});

test('сформированный из книг запрос и подтверждённый ответ сохраняют серверный эффект', async () => {
  const original = globalThis.fetch;
  let payload: any;
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push(`${init?.method} ${url}`);
    if (init?.method === 'GET') return new Response(JSON.stringify({ ok: true, capabilities: { snapshotImport: 'safe-v1' } }));
    payload = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ ok: true, message: 'ok' }));
  };
  try {
    let applied: any[] = [];
    const result = await synchronizeImport(rm(), db(), undefined, {
      upload: (projects, aiData) => uploadProjects(projects, {}, aiData),
      read: async () => payload.projects.map((p: any) => ({ ...p, nonMaterialEffect: 'исторический эффект', tags: 'ИИ' })),
      apply: projects => { applied = projects; },
    });
    assert.deepEqual(calls, ['GET ./api/upload.php?capabilities=1', 'POST ./api/upload.php']);
    assert.equal(Object.hasOwn(payload.projects[0], 'nonMaterialEffect'), false);
    assert.equal(Object.hasOwn(payload.projects[0], 'tags'), false);
    assert.equal(result.message, 'ok');
    assert.equal(applied[0].nonMaterialEffect, 'исторический эффект');
    assert.equal(applied[0].tags, 'ИИ');
  } finally { globalThis.fetch = original; }
});

test('импорт отправляет анализ ИИ только для пересечения РМ и ДБ', async () => {
  const rmFile = workbook([rmHeaders, ['', 42, 'Принят'], ['', 43, 'Только РМ']]);
  const dbFile = workbook([dbHeaders, [1, '', 7, 6, 3, 2, '', 1, '', '', '', '', '', 42, '', '', 9], [2, '', 7, 6, 3, 2, '', 1, '', '', '', '', '', 44, '', '', 9]]);
  const aiFile = workbook([['ID проекта', 'Анализ'], [42, 'сохранить'], [43, 'только РМ'], [44, 'только ДБ'], [45, 'посторонний']]);
  const parsed = await parseTwoXLSX(rmFile, dbFile, aiFile);
  assert.equal(parsed.error, null);
  assert.deepEqual(parsed.aiData, { 42: { 'Анализ': 'сохранить' } });
  const original = globalThis.fetch;
  let payload: any;
  globalThis.fetch = async (_url, init) => {
    if (init?.method === 'GET') return new Response(JSON.stringify({ ok: true, capabilities: { snapshotImport: 'safe-v1' } }));
    payload = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ ok: true, message: 'ok' }));
  };
  try {
    const result = await synchronizeImport(rmFile, dbFile, aiFile, {
      upload: (projects, aiData) => uploadProjects(projects, {}, aiData),
      read: async () => parsed.projects,
      apply: () => {},
    });
    assert.equal(result.message, 'ok');
    assert.deepEqual(payload.aiData, { 42: { 'Анализ': 'сохранить' } });
    assert.equal(payload.projects.length, 1);
  } finally { globalThis.fetch = original; }
});

test('неподтверждённый анализ ИИ не считается сохранённым', async () => {
  const ai = workbook([['ID проекта', 'Анализ'], [42, 'результат']]);
  const parsed = await parseTwoXLSX(rm(), db(), ai);
  let applied = false;
  const result = await synchronizeImport(rm(), db(), ai, {
    upload: async () => ({ ok: true, message: 'ok' }),
    read: async () => parsed.projects.map(({ aiAnalysis, ...p }) => p),
    apply: () => { applied = true; },
  });
  assert.match(result.error ?? '', /не совпадает/i);
  assert.equal(applied, false);
});

test('серверные десятичные строки и null нормализуются перед подтверждением', async () => {
  const parsed = await parseTwoXLSX(rm(), db());
  const confirmed = parsed.projects.map(p => apiProjectToFrontend({ ...p, id: p.id, rmId: 42, createdAt: '', costFOT: String(p.costFOT), laborRelease: String(p.laborRelease), laborClaimed: String(p.laborClaimed), aiVerdict: null, aiReasoning: null } as any));
  let applied = false;
  const result = await synchronizeImport(rm(), db(), undefined, { upload: async () => ({ ok: true, message: 'ok' }), read: async () => confirmed, apply: () => { applied = true; } });
  assert.equal(result.message, 'ok');
  assert.equal(applied, true);
});


test('дробная секунда не мешает графику читать дату', () => {
  assert.equal(typeof (dynamics as any).parseRUDate, 'function');
  assert.equal((dynamics as any).parseRUDate('03.02.2026 00:00:00.123')?.getFullYear(), 2026);
});

test('время в числовой дате Excel сохраняет миллисекунды', async () => {
  const row = ['', 42, 'Имя', '', 'ЦИО', '', '', '', '', '', 0, 0, 0, '', 46056 + 0.123 / 86400, 46056];
  const result = await parseTwoXLSX(workbook([rmHeaders, row]), db());
  assert.match(result.projects[0].createdDate ?? '', / 00:00:00\.123$/);
});

test('дублирующий заголовок показателя всего отклоняется', async () => {
  const headers = [...dbHeaders];
  headers[14] = 'Заявлено к высвобождению всего';
  const result = await parseTwoXLSX(rm(), db(headers));
  assert.match(result.error ?? '', /неоднознач/i);
  assert.deepEqual(result.projects, []);
});

test('при чтении API сохраняются tags и _raw без выдуманных значений', () => {
  const project = apiProjectToFrontend({ id: 1, link: '/issues/42', tags: 'ИИ, другое', _raw: ['original', 42] } as any);
  assert.equal(project.tags, 'ИИ, другое');
  assert.deepEqual(project._raw, ['original', 42]);
  const missing = apiProjectToFrontend({ id: 1 } as any);
  assert.equal(missing.tags, undefined);
  assert.equal(missing._raw, undefined);
});

test('после подтверждения того же набора исходные строки доступны для экспорта', async () => {
  const simpleRm = workbook([['', 'ID', 'Проект', 'Тема', 'ЦИО', 'Статус', 'Дата начала', 'Срок', 'Эффекты', 'ФОТ', 'Мингос', 'Дата создания', 'Дата изменения', 'ЦОД', 'Прямые'], ['', 42, 'Имя']]);
  const parsed = await parseTwoXLSX(simpleRm, db());
  let applied: typeof parsed.projects = [];
  const result = await synchronizeImport(simpleRm, db(), undefined, {
    upload: async () => ({ ok: true, message: 'ok' }),
    read: async () => parsed.projects.map(({ _raw, ...p }) => p),
    apply: projects => { applied = projects; },
  });
  assert.equal(result.message, 'ok');
  assert.deepEqual(applied[0]._raw, parsed.projects[0]._raw);
});

test('строки РМ не прикрепляются к изменившемуся серверному проекту с тем же ID', async () => {
  const simpleRm = workbook([['', 'ID', 'Проект', 'Тема', 'ЦИО', 'Статус', 'Дата начала', 'Срок', 'Эффекты', 'ФОТ', 'Мингос', 'Дата создания', 'Дата изменения', 'ЦОД', 'Прямые'], ['', 42, 'Имя']]);
  const parsed = await parseTwoXLSX(simpleRm, db());
  let applied: typeof parsed.projects = [];
  const result = await synchronizeImport(simpleRm, db(), undefined, {
    upload: async () => ({ ok: true, message: 'ok' }),
    read: async () => parsed.projects.map(({ _raw, ...p }) => ({ ...p, name: 'Изменено' })),
    apply: projects => { applied = projects; },
  });
  assert.match(result.error ?? '', /не совпадает/i);
  assert.deepEqual(applied, []);
});

test('неподтверждённый backend блокирует POST после проверки capabilities', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => { calls.push(`${init?.method} ${input}`); return new Response('{"ok":true}', { status: 200 }); };
  try {
    const result = await uploadProjects([{ link: '/issues/42' }], {});
    assert.equal(result.ok, false);
    assert.match(result.message, /безопасн/i);
    assert.deepEqual(calls, ['GET ./api/upload.php?capabilities=1']);
  } finally { globalThis.fetch = original; }
});

test('ошибки и неподходящие capabilities никогда не вызывают POST', async () => {
  const original = globalThis.fetch;
  try {
    for (const response of [
      new Response('not json'), new Response('<html>challenge</html>'),
      new Response(JSON.stringify({ ok: true, capabilities: { snapshotImport: 'safe-v2' } })),
      new Response(JSON.stringify({ ok: false, capabilities: { snapshotImport: 'safe-v1' } })),
      new Response(JSON.stringify({ ok: true, capabilities: { snapshotImport: 'safe-v1' } }), { status: 503 }),
    ]) {
      let posts = 0;
      globalThis.fetch = async (_input, init) => { if (init?.method === 'POST') posts++; return response; };
      assert.equal((await uploadProjects([{ link: '/issues/42' }], {})).ok, false);
      assert.equal(posts, 0);
    }
    globalThis.fetch = async () => { throw new Error('offline'); };
    assert.equal((await uploadProjects([{ link: '/issues/42' }], {})).ok, false);
  } finally { globalThis.fetch = original; }
});

test('подтверждённый safe-v1 разрешает POST только после свежего GET', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input, init) => {
    calls.push(`${init?.method} ${input}`);
    return new Response(JSON.stringify(init?.method === 'GET' ? { ok: true, capabilities: { snapshotImport: 'safe-v1' } } : { ok: true, inserted: 1, message: 'ok' }), { status: 200 });
  };
  try {
    assert.equal((await uploadProjects([{ link: '/issues/42' }], {})).ok, true);
    assert.deepEqual(calls, ['GET ./api/upload.php?capabilities=1', 'POST ./api/upload.php']);
  } finally { globalThis.fetch = original; }
});

test('использует показатели всего C и D, отличающиеся от E и F', async () => {
  const headers = ['Порядковый номер', 'Наименование проекта', 'Заявлено к высвобождению всего', 'Факт высвобождения трудозатрат всего', 'Заявлено к высвобождению', 'Факт высвобождения трудозатрат', 'Физическое сокращение план', 'Физическое сокращение факт', 'Срок реализации', 'Затраты, тыс. руб.', 'Статус', 'Ответственный', 'Ведомство', 'ID задачи', 'Руководство', 'Дата сокращения', 'Высвобождение Иные ЦИО'];
  const rows = [1, 'Имя', 100, 80, 12, 9, 3, 2, '', 0, '', '', '', 42, '', '', 0];
  const result = await parseTwoXLSX(rm(), workbook([headers, rows]));
  assert.equal(result.error, null);
  assert.equal(result.projects[0].laborClaimed, 100);
  assert.equal(result.projects[0].laborRelease, 80);
});

test('локальная проверка принимает корректные книги и не отправляет их на сервер', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error('network'); };
  try {
    assert.equal((await validateSingleFile(rm(), 'rm')).valid, true);
    assert.equal((await validateSingleFile(db(), 'db')).valid, true);
    const invalid = workbook([['неправильная таблица'], ['данные']]);
    assert.equal((await validateSingleFile(invalid, 'rm')).valid, false);
    assert.equal((await validateSingleFile(invalid, 'db')).valid, false);
    assert.equal(calls, 0);
  } finally { globalThis.fetch = original; }
});

test('при загрузке серверный снимок имеет приоритет над локальным', async () => {
  const cached = [{ id: 1 }] as any;
  const server = [{ id: 2 }] as any;
  assert.equal(typeof (dashboard as any).loadDashboardSnapshot, 'function', 'нужна серверная загрузка снимка');
  const result = await (dashboard as any).loadDashboardSnapshot(async () => ({ ok: true, projects: server, aiData: {} } as any), cached, async () => { throw new Error('не нужен JSON'); });
  assert.equal(result.source, 'server');
  assert.equal(result.projects[0].id, 2);
});

test('при недоступном сервере доступен помеченный локальный снимок, а пустой серверный ответ не скрывается', async () => {
  const cached = [{ id: 1 }] as any;
  const offline = await (dashboard as any).loadDashboardSnapshot(async () => ({ ok: false } as any), cached, async () => []);
  assert.equal(offline.source, 'cache');
  assert.equal(offline.projects[0].id, 1);
  const empty = await (dashboard as any).loadDashboardSnapshot(async () => ({ ok: true, projects: [], aiData: {} } as any), cached, async () => cached);
  assert.equal(empty.source, 'server');
  assert.deepEqual(empty.projects, []);
});

test('отдельная загрузка ИИ не изменяет состояние и не отправляет снимок', async () => {
  assert.equal(typeof (api as any).guardStandaloneAI, 'function');
  const result = (api as any).guardStandaloneAI();
  assert.match(result, /заблокирован/i);
});

test('условие импорта и блокировка отдельной загрузки ИИ видны до выбора файлов', () => {
  const html = renderToStaticMarkup(React.createElement(FileUploader, { onFilesLoad: () => {}, onAIFileLoad: () => {}, onClear: () => {}, hasProjectData: true, isLoading: false }));
  assert.match(html, /заблокирован/i);
  assert.match(html, /safe-v1/i);
  assert.match(html, /отдельн.*ИИ/i);
});

const paths = ['C:/Users/User/Downloads/issues_542_3989acad2e810d22ed3d.xlsx', 'C:/Users/User/Downloads/Проекты 2026 (19).xlsx'];
test('подтвержденные пользователем файлы разбираются локально без записи', { skip: !paths.every(existsSync) }, async () => {
  const data = await Promise.all(paths.map(path => readFile(path)));
  const result = await parseTwoXLSX(new File([data[0]], 'rm.xlsx'), new File([data[1]], 'db.xlsx'));
  assert.equal((await validateSingleFile(new File([data[0]], 'rm.xlsx'), 'rm')).valid, true);
  assert.equal((await validateSingleFile(new File([data[1]], 'db.xlsx'), 'db')).valid, true);
  assert.equal(result.error, null);
  assert.ok(result.projects.length > 0);
  const dbSheet = XLSX.read(data[1], { type: 'buffer' });
  const dbRows = XLSX.utils.sheet_to_json(dbSheet.Sheets[dbSheet.SheetNames[0]], { header: 1, defval: '' }) as any[][];
  const byId = new Map(dbRows.slice(1).map(row => [String(row[13]), row]));
  let differing = 0;
  for (const project of result.projects) {
    const row = byId.get(project.link.match(/\/issues\/(\d+)$/)?.[1] || '');
    assert.ok(row);
    assert.equal(project.laborClaimed, Number(row[2] || 0));
    assert.equal(project.laborRelease, Number(row[3] || 0));
    if (row[2] !== row[4] || row[3] !== row[5]) differing++;
  }
  console.log(`Различаются C/D и E/F: ${differing}`);
  console.log(`Подтвержденные файлы: ${result.projects.length} совпадающих проектов`);
});

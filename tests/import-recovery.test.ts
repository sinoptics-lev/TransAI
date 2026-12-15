import { DOMParser } from '@xmldom/xmldom';
(globalThis as any).DOMParser = DOMParser;
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { parseTwoXLSX } from '../src/hooks/useXLSXParser';
import { getStoredProjects } from '../src/hooks/useLocalStorage';
import { fetchProjects } from '../src/lib/api';
import * as parser from '../src/hooks/useXLSXParser';

class MemoryReader {
  result: ArrayBuffer | null = null;
  onload: ((event: { target: MemoryReader }) => void) | null = null;
  onerror: (() => void) | null = null;
  readAsArrayBuffer(file: File) { file.arrayBuffer().then(data => { this.result = data; this.onload?.({ target: this }); }).catch(() => this.onerror?.()); }
}
(globalThis as any).FileReader = MemoryReader;
function workbook(rows: unknown[][], name: string): File {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], name);
}
const dbHeaders = ['Порядковый номер', 'сокращение план', 'Заявлено к высвобождению всего', 'Факт высвобождения трудозатрат всего', 'сокращение факт', 'Срок реализации', 'Затраты', 'Статус', 'Ответственный', 'Ведомство', 'Руководство', 'Дата сокращения', 'Высвобождение прочее', 'ID задачи', 'Другое'];
function files(rmIds: number[], dbIds: number[]) {
  return [
    workbook([['Прочее', 'ID', 'Проект', 'Тема', 'ЦИО', 'Статус', 'Дата начала', 'Срок', 'Эффекты', 'ФОТ', 'Мингос', 'Дата создания', 'Дата изменения', 'ЦОД', 'Прямые'], ...rmIds.map(id => ['', id, `Проект ${id}`, 'Тема', '', '', '', '', '', 0, '', '', '', 0, 0])], 'rm.xlsx'),
    workbook([dbHeaders, ...dbIds.map(id => [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, id, 999])], 'db.xlsx'),
  ] as const;
}

test('дубли ID в файле ИИ запрещают импорт, не затирая анализ', async () => {
  const [rm, db] = files([42], [42]);
  const ai = workbook([['ID проекта', 'Анализ'], [42, 'первый'], [42, 'второй']], 'ai.xlsx');
  let posts = 0;
  const result = await parser.synchronizeImport(rm, db, ai, {
    upload: async () => { posts++; return { ok: true, message: '' }; }, read: async () => [], apply: () => {},
  });
  assert.match(result.error ?? '', /дубликат/i);
  assert.equal(posts, 0);
});

test('неоднозначные заголовки РМ не допускают запись', async () => {
  const rm = workbook([['Прочее', 'ID', 'Проект', 'Проект второй', 'Тема', 'ЦИО', 'Статус', 'Дата начала', 'Срок', 'Эффекты', 'ФОТ', 'Мингос', 'Дата создания', 'Дата изменения', 'ЦОД', 'Прямые'], ['', 42, 'Один', 'Другой']], 'rm.xlsx');
  const [, db] = files([42], [42]);
  let posts = 0;
  const result = await parser.synchronizeImport(rm, db, undefined, { upload: async () => { posts++; return { ok: true, message: '' }; }, read: async () => [], apply: () => {} });
  assert.match(result.error ?? '', /неоднознач/i);
  assert.equal(posts, 0);
});

test('неизвестная структура РМ запрещает запись вместо подстановки пустых полей', async () => {
  const rm = workbook([['Прочее', 'ID', 'Проект'], ['', 42, 'Проект 42']], 'unknown-rm.xlsx');
  const [, db] = files([42], [42]);
  let posts = 0;
  const result = await parser.synchronizeImport(rm, db, undefined, {
    upload: async () => { posts++; return { ok: true, message: '' }; }, read: async () => [], apply: () => {},
  });
  assert.match(result.error ?? '', /колонк/i);
  assert.equal(posts, 0);
});

test('неизвестный результат записи проверяется чтением без повторного POST', async () => {
  const [rm, db] = files([42], [42]);
  let posts = 0; let reads = 0; let applied = false;
  const result = await parser.synchronizeImport(rm, db, undefined, {
    upload: async () => { posts++; return { ok: false, message: 'тайм-аут' }; },
    read: async () => { reads++; return []; },
    apply: () => { applied = true; },
  });
  assert.equal(posts, 1); assert.equal(reads, 1); assert.equal(applied, false);
  assert.match(result.error ?? '', /тайм-аут/);
});

test('пересечение ID содержит только общие проекты', async () => {
  const [rm, db] = files([1, 2], [2, 3]);
  const result = await parseTwoXLSX(rm, db);
  assert.equal(result.error, null);
  assert.deepEqual(result.projects.map(p => p.link.match(/\/issues\/(\d+)/)?.[1]), ['2']);
});

test('подтверждение другого набора не меняет дашборд и не повторяет запись', async () => {
  const [rm, db] = files([42], [42]);
  let posts = 0; let applied = false;
  const result = await parser.synchronizeImport(rm, db, undefined, {
    upload: async () => { posts++; return { ok: true, message: 'ok' }; },
    read: async () => [], apply: () => { applied = true; },
  });
  assert.match(result.error ?? '', /не совпадает/);
  assert.equal(posts, 1); assert.equal(applied, false);
});

test('неизвестная структура ДБ запрещает запись вместо нулевых значений', async () => {
  const [rm] = files([42], [42]);
  const db = workbook([Array.from({ length: 14 }, (_, i) => `Колонка ${i}`), [1, '', '', '', '', '', '', '', '', '', '', '', '', 42]], 'unknown.xlsx');
  let posts = 0;
  const result = await parser.synchronizeImport(rm, db, undefined, {
    upload: async () => { posts++; return { ok: true, message: '' }; }, read: async () => [], apply: () => {},
  });
  assert.match(result.error ?? '', /структур|колонк|заголов/i);
  assert.equal(posts, 0);
});

test('отсутствие совпадений не вызывает запись и не изменяет состояние', async () => {
  const [rm, db] = files([1], [2]);
  let posts = 0; let applied = false;
  const result = await parser.synchronizeImport(rm, db, undefined, {
    upload: async () => { posts++; return { ok: true, message: '' }; },
    read: async () => [], apply: () => { applied = true; },
  });
  assert.match(result.error ?? '', /совпаден/i);
  assert.equal(posts, 0); assert.equal(applied, false);
});

test('успех применяет только снимок сервера после чтения', async () => {
  const [rm, db] = files([42], [42]);
  let applied: any[] = [];
  const parsed = await parseTwoXLSX(rm, db);
  const confirmed = [{ ...parsed.projects[0] }];
  const result = await parser.synchronizeImport(rm, db, undefined, {
    upload: async () => ({ ok: true, message: 'Сохранено' }),
    read: async () => confirmed,
    apply: projects => { applied = projects; },
  });
  assert.equal(result.message, 'Сохранено');
  assert.equal(applied[0].name, parsed.projects[0].name);
});

test('непустой импорт не заменяет дашборд до серверного подтверждения', async () => {
  assert.equal(typeof (parser as any).synchronizeImport, 'function', 'нужен контроллер синхронизации');
  const [rm, db] = files([42], [42]);
  let applied = false;
  const result = await (parser as any).synchronizeImport(rm, db, undefined, {
    upload: async () => ({ ok: false, message: 'тайм-аут' }),
    read: async () => { throw new Error('не должно вызываться'); },
    apply: () => { applied = true; },
  });
  assert.equal(applied, false);
  assert.match(result.error, /тайм-аут/);
});

test('недоступный API не выдаётся за успешный пустой ответ', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try { const result = await fetchProjects(); assert.equal(result.ok, false); }
  finally { globalThis.fetch = original; }
});

test('даты РМ извлекаются по заголовкам, не из N и O', async () => {
  const [_, db] = files([42], [42]);
  const headers = ['Прочее', 'ID', 'Проект', 'Дата создания', 'Дата изменения', ...Array(10).fill('')];
  const row = ['', 42, 'Проект', '01.01.2020', '02.01.2020', '', '', '', '', '', '', '', '', 'НЕ ДАТА', 'НЕ ДАТА'];
  const result = await parseTwoXLSX(workbook([headers, row], 'rm.xlsx'), db);
  assert.equal(result.projects[0].createdDate, '01.01.2020');
  assert.equal(result.projects[0].updatedDate, '02.01.2020');
});

test('поля ДБ читаются по заголовкам, а не по расположению', async () => {
  const rm = workbook([['Другое', 'ID', 'Проект'], ['', 42, 'Проект 42']], 'rm.xlsx');
  const headers = [...dbHeaders];
  [headers[0], headers[7]] = [headers[7], headers[0]];
  [headers[1], headers[6]] = [headers[6], headers[1]];
  [headers[12], headers[11]] = [headers[11], headers[12]];
  const row = ['В работе', 5000, 0, 0, 0, '', 0, 1, '', '', '', 0, '01.02.2026', 42, 999];
  const db = workbook([headers, row], 'db.xlsx');
  const result = await parseTwoXLSX(rm, db);
  assert.equal(result.error, null);
  assert.equal(result.projects[0].costTotal, 5000);
  assert.equal(result.projects[0].dbStatus, 'В работе');
  assert.equal(result.projects[0].reductionDate, '01.02.2026');
});

test('недопустимый дробный ID в РМ отклоняет импорт целиком', async () => {
  const [rm, db] = files([42, 42.4], [42]);
  const result = await parseTwoXLSX(rm, db);
  assert.match(result.error ?? '', /ID/i);
  assert.deepEqual(result.projects, []);
});

test('повтор ID в РМ отклоняет импорт', async () => {
  const [rm, db] = files([42, 42], [42]);
  const result = await parseTwoXLSX(rm, db);
  assert.match(result.error ?? '', /дубликат|повтор/i);
  assert.deepEqual(result.projects, []);
});

test('повтор ID в ДБ отклоняет импорт', async () => {
  const [rm, db] = files([42], [42, 42]);
  const result = await parseTwoXLSX(rm, db);
  assert.match(result.error ?? '', /дубликат|повтор/i);
  assert.deepEqual(result.projects, []);
});

test('сопоставляет B РМ и N ДБ, не используя L как ID или N как дату', async () => {
  const rm = workbook([['Другое', 'ID', 'Проект'], [999, 42, 'Проект 42']], 'rm.xlsx');
  const [headers, row] = [ [...dbHeaders], [1, 0, 0, 0, 0, '', 0, '', '', '', '', 777, 0, 42, ''] ];
  const db = workbook([headers, row], 'db.xlsx');
  const result = await parseTwoXLSX(rm, db);
  assert.equal(result.error, null);
  assert.equal(result.projects.length, 1);
  assert.match(result.projects[0].link, /\/42$/);
  assert.notEqual(result.projects[0].reductionDate, '42');
});

test('пустой сохранённый массив не перекрывает сервер', () => {
  (globalThis as any).localStorage = { getItem: () => '[]' };
  assert.equal(getStoredProjects(), null);
});

test('несовпадающие ID дают ошибку и не создают снимок', async () => {
  const [rm, db] = files([1], [2]);
  const result = await parseTwoXLSX(rm, db);
  assert.match(result.error ?? '', /совпаден/i);
  assert.deepEqual(result.projects, []);
});

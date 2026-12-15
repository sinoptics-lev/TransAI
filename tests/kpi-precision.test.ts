import { DOMParser } from '@xmldom/xmldom';
(globalThis as any).DOMParser = DOMParser;
import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as XLSX from 'xlsx';
import { parseTwoXLSX } from '../src/hooks/useXLSXParser';
import { computeDashboardData } from '../src/hooks/useDashboardData';
import { KPICards } from '../src/sections/KPICards';

class MemoryReader {
  result: ArrayBuffer | null = null;
  onload: ((event: { target: MemoryReader }) => void) | null = null;
  onerror: (() => void) | null = null;
  readAsArrayBuffer(file: File) {
    file.arrayBuffer().then(data => { this.result = data; this.onload?.({ target: this }); }).catch(() => this.onerror?.());
  }
}
(globalThis as any).FileReader = MemoryReader;
function workbook(rows: unknown[][]): File {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], 'fixture.xlsx');
}

const rmHeaders = ['*', '#', 'Проект', 'Трекер', 'ЦИО проекта', 'Тема', 'Статус', 'Дата начала', 'Срок завершения', 'Эффекты', 'ФОТ разработчиков, тыс.руб.', 'Затраты на ЦОД, тыс.руб.', 'Прямые затраты', 'Реализовано Мингосуправления', 'Создано', 'Обновлено'];
const dbHeaders = ['Порядковый номер', 'Наименование проекта', 'Заявлено к высвобождению всего', 'Факт высвобождения трудозатрат всего', 'Физическое сокращение план', 'Физическое сокращение факт', 'Срок реализации', 'Затраты, тыс. руб.', 'Статус', 'Ответственный', 'Ведомство', 'Руководство', 'Дата сокращения', 'ID задачи', '', '', 'Высвобождение Иные ЦИО'];

test('импортированные сотые C и D сохраняются, C отображается в KPI', async () => {
  const rm = workbook([rmHeaders, ['', 42, 'Имя', '', 'ЦИО', '', '', '', '', '', 0, 0, 0, '', '', '']]);
  const db = workbook([dbHeaders, [1, '', 7.23, 6.78, 3, 2, '', 1, '', '', '', '', '', 42, '', '', 9]]);
  const result = await parseTwoXLSX(rm, db);
  assert.equal(result.error, null);
  assert.equal(result.projects.length, 1);
  assert.equal(result.projects[0].laborClaimed, 7.23);
  assert.equal(result.projects[0].laborRelease, 6.78);
  const data = computeDashboardData(result.projects);
  assert.equal(data.totalLaborRelease, 6.78);
  const cards = renderToStaticMarkup(React.createElement(KPICards, { data }));
  assert.match(cards, /Высвобождение трудозатрат<\/div><div[^>]*>7,23<\/div>/);
});

test('заявленное KPI сохраняет привычную десятую для целых и десятых', () => {
  for (const [claimed, expected] of [[7, '7,0'], [7.2, '7,2']] as const) {
    const data = { ...computeDashboardData([]), totalLaborClaimed: claimed };
    const cards = renderToStaticMarkup(React.createElement(KPICards, { data }));
    assert.ok(cards.includes(`>${expected}</div><div`));
  }
});

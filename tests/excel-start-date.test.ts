import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Buffer } from 'node:buffer';
import * as XLSX from 'xlsx';
const CFB = createRequire(import.meta.url)('xlsx').CFB;
import { DOMParser } from '@xmldom/xmldom';
(globalThis as any).DOMParser = DOMParser;
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseTwoXLSX, synchronizeImport, exportEnrichedRM, setRMHeaders } from '../src/hooks/useXLSXParser';
import { formatStartDate, formatDate } from '../src/lib/date';
import { loadDashboardSnapshot } from '../src/hooks/useDashboardData';

class MemoryReader {
  result: ArrayBuffer | null = null;
  onload: ((event: { target: MemoryReader }) => void) | null = null;
  onerror: (() => void) | null = null;
  readAsArrayBuffer(file: File) { file.arrayBuffer().then(data => { this.result = data; this.onload?.({ target: this }); }).catch(() => this.onerror?.()); }
}
(globalThis as any).FileReader = MemoryReader;
function book(rows: unknown[][], date1904 = false): File {
  const wb = XLSX.utils.book_new();
  wb.Workbook = { WBProps: { date1904 } };
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' })], 'fixture.xlsx');
}
const rmHeaders = ['Прочее', 'ID', 'Проект', 'Тема', 'ЦИО', 'Статус', 'Дата начала', 'Срок', 'Эффекты', 'ФОТ', 'Мингос', 'Дата создания', 'Дата изменения', 'ЦОД', 'Прямые'];
const dbHeaders = ['Порядковый номер', 'сокращение план', 'Заявлено к высвобождению всего', 'Факт высвобождения трудозатрат всего', 'сокращение факт', 'Срок реализации', 'Затраты', 'Статус', 'Ответственный', 'Ведомство', 'Руководство', 'Дата сокращения', 'Высвобождение прочее', 'ID задачи', 'Другое'];
async function parse(value: unknown, date1904 = false) {
  const rm = book([rmHeaders, ['', 42, 'Проект', '', '', '', value]], date1904);
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  const result = await parseTwoXLSX(rm, db);
  assert.equal(result.error, null);
  return result.projects[0].startDate;
}
test('типизированная ISO дата XLSX не сдвигается эпохой книги', async () => {
  for (const date1904 of [false, true]) {
    const wb = XLSX.utils.book_new();
    wb.Workbook = { WBProps: { date1904 } };
    const sheet = XLSX.utils.aoa_to_sheet([rmHeaders, ['', 42, 'Проект', '', '', '', '']]);
    sheet.G2 = { t: 'd', v: new Date('2026-02-03T00:00:00.000Z') };
    XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
    const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const archive = XLSX.read(bytes, { type: 'buffer', bookFiles: true }) as any;
    const xml = Buffer.from(archive.files['xl/worksheets/sheet1.xml'].content).toString();
    assert.match(xml, /<c r="G2"[^>]*t="d"/);
    const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
    const result = await parseTwoXLSX(new File([bytes], 'date.xlsx'), db);
    assert.equal(result.error, null);
    assert.equal(result.projects[0].startDate, '03.02.2026');
  }
});
test('XLSX с датами без адреса отклоняется до upload, включая строки с ошибкой', async () => {
  const db = book([dbHeaders, ...[42, 43, 44].map(id => [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, id, ''])]);
  for (const date1904 of [false, true]) for (const withError of [false, true]) {
    const wb = XLSX.utils.book_new();
    wb.Workbook = { WBProps: { date1904 } };
    const sheet = XLSX.utils.aoa_to_sheet([rmHeaders, ['', 42, 'Первый', '', '', '', ''], ['', 43, 'Второй', '', '', '', ''], ['', 44, 'Третий', '', '', '', '03.02.2026']]);
    sheet.G2 = { t: 'd', v: new Date('2026-02-03T00:00:00Z') };
    sheet.G3 = { t: 'd', v: new Date('1900-01-01T00:00:00Z') };
    if (withError) sheet.G4 = { t: 'e', v: 7 };
    XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
    const original = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const archive = XLSX.read(original, { type: 'buffer', bookFiles: true }) as any;
    const zip = CFB.utils.cfb_new();
    for (const path of archive.keys as string[]) {
      const content = archive.files[path]?.content;
      if (!content || path.endsWith('/')) continue;
      let data = Buffer.from(content);
      if (path === 'xl/worksheets/sheet1.xml') {
        const xml = data.toString();
        assert.match(xml, /<c r="G2"[^>]*t="d"/);
        assert.match(xml, /<c r="G3"[^>]*t="d"/);
        data = Buffer.from(xml.replace('<c r="G2"', '<c').replace('<c r="G3"', '<c'));
      }
      CFB.utils.cfb_add(zip, path, data);
    }
    const bytes = CFB.write(zip, { type: 'buffer', fileType: 'zip' });
    const check = XLSX.read(bytes, { type: 'buffer', bookFiles: true }) as any;
    const xml = Buffer.from(check.files['xl/worksheets/sheet1.xml'].content).toString();
    assert.equal((xml.match(/<c s="1" t="d"/g) ?? []).length, 2);
    assert.equal(check.Sheets.Sheet1.G2.t, 'n');
    assert.equal(check.Sheets.Sheet1.G3.t, 'n');
    if (withError) assert.equal(check.Sheets.Sheet1.G4.t, 'e');
    let uploads = 0, reads = 0, applies = 0;
    const result = await synchronizeImport(new File([bytes], 'noref.xlsx'), db, undefined, {
      upload: async () => { uploads++; return { ok: true, message: 'ok' }; },
      read: async () => { reads++; return []; },
      apply: () => { applies++; },
    });
    assert.match(result.error ?? '', /дата.*без адреса/i, `1904=${date1904}, error=${withError}`);
    assert.equal(uploads, 0);
    assert.equal(reads, 0);
    assert.equal(applies, 0);
  }
});
test('типизированная дата до марта 1900 сохраняет календарный день', async () => {
  for (const date1904 of [false, true]) {
    const wb = XLSX.utils.book_new();
    wb.Workbook = { WBProps: { date1904 } };
    const sheet = XLSX.utils.aoa_to_sheet([rmHeaders, ['', 42, 'Проект', '', '', '', '']]);
    sheet.G2 = { t: 'd', v: new Date('1900-01-01T00:00:00Z') };
    XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
    const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
    const result = await parseTwoXLSX(new File([bytes], 'date.xlsx'), db);
    assert.equal(result.error, null);
    assert.equal(result.projects[0].startDate, '01.01.1900');
  }
});
test('ошибка Excel в дате блокирует импорт с номером строки', async () => {
  const wb = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet([rmHeaders, ['', 42, 'Проект', '', '', '', '']]);
  sheet.G2 = { t: 'e', v: 7 };
  XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
  const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const archive = XLSX.read(bytes, { type: 'buffer', bookFiles: true }) as any;
  assert.match(Buffer.from(archive.files['xl/worksheets/sheet1.xml'].content).toString(), /<c r="G2"[^>]*t="e"/);
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  const result = await parseTwoXLSX(new File([bytes], 'error.xlsx'), db);
  assert.match(result.error ?? '', /дата начала.*строка 2/i);
  assert.deepEqual(result.projects, []);
});
test('смещённый диапазон XLSX: ошибка даты блокирует импорт с физической строкой', async () => {
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  for (const start of ['A5', 'B5']) {
    const wb = XLSX.utils.book_new();
    const rows = start === 'A5' ? [['Прочее', 'ID', 'Проект', 'Дата начала'], ['', 42, 'Проект', '']] : [['ID', 'Проект', 'Дата начала'], [42, 'Проект', '']];
    const sheet = XLSX.utils.sheet_add_aoa({}, rows, { origin: start });
    sheet['!ref'] = `${start}:D6`;
    sheet.D6 = { t: 'e', v: 7 };
    XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
    const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const check = XLSX.read(bytes, { type: 'buffer' });
    assert.equal(check.Sheets.Sheet1['!ref'], `${start}:D6`);
    assert.equal(check.Sheets.Sheet1.D6.t, 'e');
    let uploads = 0;
    const result = await synchronizeImport(new File([bytes], 'error.xlsx'), db, undefined, {
      upload: async () => { uploads++; return { ok: true, message: 'ok' }; },
      read: async () => [], apply: () => {},
    });
    assert.match(result.error ?? '', /дата начала.*строка 6/i, start);
    assert.equal(uploads, 0);
  }
});
test('смещённый диапазон XLSX: typed t=d в книге 1904 не сдвигается', async () => {
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  for (const start of ['A5', 'B5']) {
    const wb = XLSX.utils.book_new();
    wb.Workbook = { WBProps: { date1904: true } };
    const rows = start === 'A5' ? [['Прочее', 'ID', 'Проект', 'Дата начала'], ['', 42, 'Проект', '']] : [['ID', 'Проект', 'Дата начала'], [42, 'Проект', '']];
    const sheet = XLSX.utils.sheet_add_aoa({}, rows, { origin: start });
    sheet['!ref'] = `${start}:D6`;
    sheet.D6 = { t: 'd', v: new Date('2026-02-03T00:00:00Z') };
    XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
    const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
    const check = XLSX.read(bytes, { type: 'buffer', bookFiles: true }) as any;
    assert.equal(check.Sheets.Sheet1['!ref'], `${start}:D6`);
    assert.match(Buffer.from(check.files['xl/worksheets/sheet1.xml'].content).toString(), /<c r="D6"[^>]*t="d"/);
    const result = await parseTwoXLSX(new File([bytes], 'date.xlsx'), db);
    assert.equal(result.error, null, start);
    assert.equal(result.projects[0].startDate, '03.02.2026', start);
    assert.equal(result.projects[0]._raw?.at(-1), '03.02.2026', start);
  }
});
test('смещённая ошибка Excel блокирует upload даже при полной структуре РМ', async () => {
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  const headers = ['ID', 'Проект', 'Дата начала', ...rmHeaders.slice(3, 6), ...rmHeaders.slice(7)];
  const sheet = XLSX.utils.sheet_add_aoa({}, [headers, [42, 'Проект', '']], { origin: 'B5' });
  sheet['!ref'] = `B5:${XLSX.utils.encode_col(headers.length)}6`;
  sheet.D6 = { t: 'e', v: 7 };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
  const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  let uploads = 0;
  const result = await synchronizeImport(new File([bytes], 'error.xlsx'), db, undefined, {
    upload: async () => { uploads++; return { ok: true, message: 'ok' }; },
    read: async () => [], apply: () => {},
  });
  assert.match(result.error ?? '', /дата начала.*строка 6/i);
  assert.equal(uploads, 0);
});
test('смещение и пустая строка сохраняют физические номера ошибок даты и ID', async () => {
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  for (const [id, date, message] of [[42, 60, /дата начала.*строка 7/i], [42, '2958466', /дата начала.*строка 7/i], ['', '03.02.2026', /ID.*строка 7/i]] as const) {
    const sheet = XLSX.utils.sheet_add_aoa({}, [['ID', 'Проект', 'Дата начала'], [], [id, 'Проект', date]], { origin: 'B5' });
    sheet['!ref'] = 'B5:D7';
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
    const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const result = await parseTwoXLSX(new File([bytes], 'invalid.xlsx'), db);
    assert.match(result.error ?? '', message);
    assert.deepEqual(result.projects, []);
  }
});
test('экспорт и повторный импорт смещённой книги B5 сохраняют дату и ID', async () => {
  const headers = ['ID', 'Проект', 'Дата начала', ...rmHeaders.slice(3, 6), ...rmHeaders.slice(7)];
  const sheet = XLSX.utils.sheet_add_aoa({}, [headers, [42, 'Проект', '']], { origin: 'B5' });
  sheet['!ref'] = `B5:${XLSX.utils.encode_col(headers.length)}6`;
  sheet.D6 = { t: 'd', v: new Date('2026-02-03T00:00:00Z') };
  const wb = XLSX.utils.book_new();
  wb.Workbook = { WBProps: { date1904: true } };
  XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1');
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  const initial = await parseTwoXLSX(new File([XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true })], 'shifted.xlsx'), db);
  assert.equal(initial.error, null);
  setRMHeaders(initial.rmHeaders!);
  const dir = mkdtempSync(join(tmpdir(), 'transai-shift-export-'));
  try {
    const path = join(dir, 'export.xlsx');
    exportEnrichedRM(initial.projects, path);
    const again = await parseTwoXLSX(new File([readFileSync(path)], 'export.xlsx'), db);
    assert.equal(again.error, null);
    assert.equal(again.projects[0].startDate, '03.02.2026');
    assert.equal(again.projects[0].link, initial.projects[0].link);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('Strict OOXML и Transitional выбирают первый лист по relationships', async () => {
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  const wb = XLSX.utils.book_new();
  wb.Workbook = { WBProps: { date1904: true } };
  for (const [name, date] of [['Физически первый', '2028-04-05'], ['Первый в книге', '2026-02-03']] as const) {
    const sheet = XLSX.utils.aoa_to_sheet([rmHeaders, ['', 42, name, '', '', '', '']]);
    sheet.G2 = { t: 'd', v: new Date(`${date}T00:00:00Z`) };
    XLSX.utils.book_append_sheet(wb, sheet, name);
  }
  const original = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true });
  const archive = XLSX.read(original, { type: 'buffer', bookFiles: true }) as any;
  const transitional = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const strict = 'http://purl.oclc.org/ooxml/officeDocument/relationships';
  for (const strictMode of [false, true]) {
    const zip = CFB.utils.cfb_new();
    for (const path of archive.keys as string[]) {
      const content = archive.files[path]?.content;
      if (!content || path.endsWith('/')) continue;
      let data = Buffer.from(content);
      if (path === 'xl/workbook.xml') {
        let text = data.toString();
        const sheets = text.match(/<sheet\b[^>]*\/>/g)!;
        assert.equal(sheets.length, 2);
        text = text.replace(sheets.join(''), [sheets[1], sheets[0]].join(''));
        if (strictMode) text = text.replaceAll(transitional, strict);
        data = Buffer.from(text);
      }
      if (strictMode && path.endsWith('.xml')) {
        data = Buffer.from(data.toString().replaceAll('http://schemas.openxmlformats.org/spreadsheetml/2006/main', 'http://purl.oclc.org/ooxml/spreadsheetml/main'));
      }
      if (strictMode && path.endsWith('.rels')) data = Buffer.from(data.toString().replaceAll(transitional, strict));
      CFB.utils.cfb_add(zip, path, data);
    }
    const bytes = CFB.write(zip, { type: 'buffer', fileType: 'zip' });
    const check = XLSX.read(bytes, { type: 'buffer', bookFiles: true }) as any;
    assert.equal(check.SheetNames[0], 'Первый в книге');
    assert.match(Buffer.from(check.files['xl/workbook.xml'].content).toString(), strictMode ? /purl\.oclc\.org\/ooxml\/officeDocument\/relationships/ : /schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships/);
    const result = await parseTwoXLSX(new File([bytes], 'namespaces.xlsx'), db);
    assert.equal(result.error, null, `strict=${strictMode}`);
    assert.equal(result.projects[0].name, 'Первый в книге');
    assert.equal(result.projects[0].startDate, '03.02.2026');
  }
});
test('экспорт и повторный импорт сохраняют даты 1904 и остальные столбцы', async () => {
  const row = ['маркер', 42, 'Проект', 'Тема', 'ЦИО', 'Статус', 46056.75, 'срок', 'эффект', 12, 'Да', 46056, 46057, 4, 5];
  const rm = book([rmHeaders, row], true);
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  const initial = await parseTwoXLSX(rm, db);
  assert.equal(initial.error, null);
  setRMHeaders(initial.rmHeaders!);
  const dir = mkdtempSync(join(tmpdir(), 'transai-date-export-'));
  try {
    const path = join(dir, 'export.xlsx');
    const numeric = initial.projects[0];
    const rowText = [...row]; rowText[6] = '46056'; rowText[1] = 43;
    const db43 = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 43, '']]);
    const text = await parseTwoXLSX(book([rmHeaders, rowText], true), db43);
    assert.equal(text.error, null);
    setRMHeaders(initial.rmHeaders!);
    exportEnrichedRM([numeric, text.projects[0]], path);
    const bytes = readFileSync(path);
    const wb = XLSX.read(bytes, { type: 'buffer' });
    const exported = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }) as unknown[][];
    for (let c = 0; c < row.length; c++) if (c !== 6) assert.equal(exported[1][c], row[c], `column ${c}`);
    const dbBoth = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, ''], [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 43, '']]);
    const again = await parseTwoXLSX(new File([bytes], 'export.xlsx'), dbBoth);
    assert.equal(again.error, null);
    assert.equal(again.projects[0].startDate, '04.02.2030');
    assert.equal(again.projects[1].startDate, '04.02.2030');
    assert.equal(again.projects[0].createdDate, initial.projects[0].createdDate);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('текстовые serial используют календарь книги и legacy диапазон до 9999 года', async () => {
  for (const [value, epoch, expected] of [['46056', true, '04.02.2030'], ['46056.75', true, '04.02.2030'], ['46056', false, '03.02.2026'], ['100000', false, '14.10.2173'], ['2957003', true, '31.12.9999'], ['2026', true, '2026']] as const) {
    assert.equal(await parse(value, epoch), expected);
  }
  assert.equal(formatStartDate('100000'), '14.10.2173');
  assert.equal(formatStartDate('2958465'), '31.12.9999');
  assert.equal(formatStartDate('2958466'), '2958466');
});
test('недопустимый текстовый serial отклоняет импорт без upload и сохраняет readback', async () => {
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  const existing = await parseTwoXLSX(book([rmHeaders, ['', 42, 'Прежний проект', '', '', '', '03.02.2026']]), db);
  assert.equal(existing.error, null);
  let saved = structuredClone(existing.projects);
  const read = async () => structuredClone(saved);
  const before = await read();
  let uploads = 0, applies = 0;
  for (const [value, date1904] of [['2957004', true], [' 2957004.75 ', true], ['2958466', false], ['00000', false]] as const) {
    const rm = book([rmHeaders, ['', 43, 'Другой проект', '', '', '', '46056'], ['', 42, 'Проект', '', '', '', value]], date1904);
    const outcome = await synchronizeImport(rm, db, undefined, {
      upload: async projects => { uploads++; saved = structuredClone(projects); return { ok: true, message: 'ok' }; },
      read,
      apply: () => { applies++; },
    });
    assert.match(outcome.error ?? '', /дата начала.*строка 3/i, `${value}, 1904=${date1904}`);
    assert.equal(uploads, 0);
    assert.equal(applies, 0);
    assert.deepEqual(await read(), before);
  }
});
test('неверный суффикс текстовой даты остаётся видимым', async () => {
  for (const value of ['2026-02-03garbage', '03.02.2026XYZ', '2026-02-03T99:88:00Z', '31.02.2026', '2026-13-01']) {
    assert.equal(await parse(value), value);
    assert.equal(formatStartDate(value), value);
  }
  for (const [value, expected] of [['2026-02-03', '03.02.2026'], ['3.2.2026', '03.02.2026'], ['2026-02-03T23:30:00Z', '03.02.2026'], ['2026-02-03 23:30:00', '03.02.2026']] as const) assert.equal(formatStartDate(value), expected);
});
test('реальный импорт числа Excel 1900 сохраняет календарную дату', async () => {
  assert.equal(await parse(46056), '03.02.2026');
});
test('реальный импорт использует календарь 1904', async () => {
  assert.equal(await parse(46056, true), '04.02.2030');
  assert.equal(await parse(0, true), '01.01.1904');
});
test('ошибочные числовые даты отклоняют импорт вместо неоднозначной строки', async () => {
  for (const [value, date1904] of [[60, false], [60.5, false], [-1, false], [0, false], [2958466, false], [-1, true], [2957004, true]] as const) {
    const rm = book([rmHeaders, ['', 42, 'Проект', '', '', '', value]], date1904);
    const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
    const result = await parseTwoXLSX(rm, db);
    assert.match(result.error ?? '', /дата начала/i, `${value}, 1904=${date1904}`);
    assert.deepEqual(result.projects, []);
  }
});
test('границы и дробная часть обеих систем интерпретируются без округления', async () => {
  for (const [value, date1904, expected] of [[1, false, '01.01.1900'], [59.99, false, '28.02.1900'], [61, false, '01.03.1900'], [46056.99999, false, '03.02.2026'], [60, true, '01.03.1904'], [46056.99999, true, '04.02.2030'], [2958465.9, false, '31.12.9999'], [2957003.9, true, '31.12.9999']] as const) assert.equal(await parse(value, date1904), expected);
});
test('текстовые даты и пустые значения сохраняются при импорте', async () => {
  for (const value of ['03.02.2026', '2026-02-03', '', 'не дата', '31.02.2026']) assert.equal(await parse(value, true), value);
  assert.equal(formatStartDate('2026-02-03T23:30:00Z'), '03.02.2026');
  assert.equal(formatStartDate('03.02.2026'), '03.02.2026');
  assert.equal(formatStartDate(''), '—');
});
test('недопустимые и неоднозначные строки не становятся вымышленными датами', () => {
  for (const value of ['60', '60.5', '-1', '0', '2026', '1e4', '2958466', '1e20', '999999999999', 'not a date', '1,2', '0x10']) assert.equal(formatStartDate(value), value);
  assert.equal(formatStartDate('46056.75'), '03.02.2026');
  assert.equal(formatDate('46056'), '01.01.46056'); // unrelated fields are unchanged
});
test('импорт и серверное подтверждение сохраняют дату 1904 при перезагрузке', async () => {
  const rm = book([rmHeaders, ['', 42, 'Проект', '', '', '', 46056.75]], true);
  const db = book([dbHeaders, [1, 0, 0, 0, 0, '', 0, '', '', '', '', '', 0, 42, '']]);
  let saved: any[] = [], applied: any[] = [];
  const outcome = await synchronizeImport(rm, db, undefined, {
    upload: async projects => { saved = structuredClone(projects); return { ok: true, message: 'ok' }; },
    read: async () => structuredClone(saved), apply: projects => { applied = projects; },
  });
  assert.equal(outcome.error, undefined);
  assert.equal(saved[0].startDate, '04.02.2030');
  assert.equal(applied[0].startDate, '04.02.2030');
  const snapshot = await loadDashboardSnapshot(async () => ({ ok: true, projects: saved.map(p => ({ ...p, rmId: 42 })), count: 1, aiData: {} } as any), null, async () => { throw new Error('fallback'); });
  assert.equal(snapshot.source, 'server');
  assert.equal(snapshot.projects[0].startDate, '04.02.2030');
});

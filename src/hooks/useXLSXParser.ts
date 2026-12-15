import * as XLSX from 'xlsx';
import type { Project, AIAnalysis } from '@/types/project';
import { parseEffects } from '@/lib/parseEffects';
import { excelDate, excelDateText, formatStartDate, isExcelDateText } from '@/lib/date';

interface ParseResult {
  projects: Project[];
  error: string | null;
  rmHeaders?: (string | number)[];
}

export type AIRecordMap = Record<number, AIAnalysis>;

function extractVerdictFromAI(analysis: AIAnalysis): string {
  const positivePatterns = ['однозначно рекомендуется','рекомендован к внедрению','рекомендуется к внедрению','рекомендуется','рекомендован','целесообразно','эффективен','положительная дельта','окупаемость'];
  const negativePatterns = ['не рекомендован к внедрению','не рекомендуется','не рекомендован','нецелесообразно','неэффективен','отрицательная дельта','не окупается'];
  for (const value of Object.values(analysis)) {
    const val = String(value).toLowerCase();
    for (const p of negativePatterns) { if (val.includes(p)) return 'не рекомендован к внедрению'; }
    for (const p of positivePatterns) { if (val.includes(p)) return 'рекомендован к внедрению'; }
  }
  return 'Нет данных';
}

function safeFloat(val: unknown): number {
  if (val === null || val === undefined || (typeof val === 'string' && val.trim() === '')) return 0;
  const text = String(val).replace(/\s/g, '').replace(',', '.');
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) throw new Error(`Недопустимое числовое значение: ${String(val)}`);
  const n = Number(text);
  if (!Number.isFinite(n)) throw new Error(`Недопустимое числовое значение: ${String(val)}`);
  return n;
}

function releaseTotal(value: unknown, column: string, row: number): number {
  const n = safeFloat(value);
  // projects.labor_claimed/labor_release are DECIMAL(12,2); reject lossy input.
  if (Math.abs(n) >= 1e10 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-7) {
    throw new Error(`Недопустимая точность или диапазон числа ДБ ${column}, строка ${row}`);
  }
  return n;
}

function safeStr(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

/** Parse date from XLSX — handles Date objects, Excel serial numbers, strings */
function parseDate(val: unknown): string {
  if (val === null || val === undefined || val === '') return '';
  if (val instanceof Date) {
    if (isNaN(val.getTime())) return '';
    return fmtDate(val);
  }
  if (typeof val === 'number') {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(val * 86400000));
    const date = `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
    const millis = d.getUTCMilliseconds() ? `.${String(d.getUTCMilliseconds()).padStart(3, '0')}` : '';
    const time = val % 1 !== 0 ? ` ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}${millis}` : '';
    return date + time;
  }
  const s = String(val).trim();
  const iso = s.match(/^(\d{4})[-.](\d{2})[-.](\d{2})(.*)$/);
  if (iso) return `${iso[3]}.${iso[2]}.${iso[1]}${iso[4]}`;
  const ru = s.match(/^(\d{2})\.(\d{2})\.(\d{4})(.*)$/);
  if (ru) return s;
  return s;
}

function fmtDate(d: Date): string {
  return `${String(d.getDate()).padStart(2,'0')}.${String(d.getMonth()+1).padStart(2,'0')}.${d.getFullYear()}`;
}

interface DBRecord {
  dbNumber: number; dbLeader: string; laborClaimed: number; laborRelease: number;
  reductionPlan: number; reductionActual: number; dbStatus: string; deadline: string;
  totalCost: number; department: string; dbResponsible: string; releaseOther: number;
  reductionDate: string;
}

function findColIdx(headers: string[], ...names: string[]): number {
  for (const name of names) {
    const matches = headers.map((h, idx) => ({ h, idx })).filter(({h}) => h.toLowerCase().includes(name.toLowerCase()));
    if (matches.length > 1) throw new Error(`Неоднозначный заголовок: ${name}`);
    if (matches.length === 1) return matches[0].idx;
  }
  return -1;
}

function sourceId(value: unknown, source: string, row: number): number {
  const text = String(value ?? '').trim();
  const id = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`Недопустимый ID в файле ${source}, строка ${row}`);
  return id;
}

function idColumn(headers: string[], index: number, source: string, aliases: string[]): number {
  const matches = headers.map((header, i) => aliases.includes(header.trim().toLowerCase()) ? i : -1).filter(i => i >= 0);
  if (matches.length !== 1 || matches[0] !== index) throw new Error(`Неверный или неоднозначный заголовок ID в файле ${source} (ожидается столбец ${source === 'РМ' ? 'B' : 'N'})`);
  return index;
}

function typedXlsxDateCells(workbook: XLSX.WorkBook): Map<string, string> {
  // SheetJS turns XML t=d into a 1900 serial unless cellDates is set, while
  // cellDates also turns date-formatted numeric cells into Date objects.
  // Inspect the first sheet's XML to distinguish the two without changing
  // how any other column is parsed.
  const files = (workbook as XLSX.WorkBook & { files?: Record<string, { content?: Uint8Array }> }).files;
  if (!files?.['xl/workbook.xml']) return new Map(); // legacy XLS and XLSB do not use XML t=d
  const text = (path: string) => {
    const content = files[path]?.content;
    if (!content) throw new Error(`Не удалось прочитать XLSX: ${path}`);
    return new TextDecoder('utf-8').decode(content);
  };
  const xml = (path: string) => {
    const doc = new DOMParser().parseFromString(text(path), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error(`Недопустимый XML XLSX: ${path}`);
    return doc;
  };
  const workbookXml = xml('xl/workbook.xml');
  const firstSheet = workbookXml.getElementsByTagNameNS('*', 'sheet')[0];
  const relationId = firstSheet?.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id') ||
    firstSheet?.getAttributeNS('http://purl.oclc.org/ooxml/officeDocument/relationships', 'id');
  const relationships = xml('xl/_rels/workbook.xml.rels').getElementsByTagNameNS('*', 'Relationship');
  const relation = Array.from(relationships).find(item => item.getAttribute('Id') === relationId);
  const target = relation?.getAttribute('Target');
  if (!target) throw new Error('Не удалось определить первый лист XLSX');
  const path = new URL(target, 'https://xlsx.invalid/xl/workbook.xml').pathname.slice(1);
  const cells = xml(path).getElementsByTagNameNS('*', 'c');
  const dates = Array.from(cells).filter(cell => cell.getAttribute('t') === 'd');
  // Without a cell reference its position depends on the worksheet structure
  // and SheetJS's parsing rules. Do not apply the workbook epoch to a typed date.
  if (dates.some(cell => !cell.getAttribute('r'))) throw new Error('Не удалось импортировать XLSX: типизированная дата без адреса ячейки. Пересохраните файл в Excel и повторите импорт.');
  return new Map(dates.map(cell => [cell.getAttribute('r')!, cell.getElementsByTagNameNS('*', 'v')[0]?.textContent ?? '']));
}

function parseRMFile(file: File): Promise<{ records: Project[]; headers: (string | number)[] }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const wb = XLSX.read(data, { type: 'array', bookFiles: true });
        const typedDates = typedXlsxDateCells(wb);
        const sheet = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' }) as unknown[][];
        if (rows.length === 0) { resolve({ records: [], headers: [] }); return; }
        const origin = XLSX.utils.decode_range(sheet['!ref']!).s;
        const date1904 = wb.Workbook?.WBProps?.date1904 === true;

        const headers = rows[0].map(h => (h === undefined || h === null ? '' : String(h).trim()));

        const colIdx = {
          id: idColumn(headers, 1 - origin.c, 'РМ', ['#', '№', 'id']),
          name: findColIdx(headers.map(h => h.toLowerCase() === 'цио проекта' ? '' : h), 'Проект'),
          tracker: findColIdx(headers, 'Трекер'),
          status: findColIdx(headers, 'Статус'),
          startDate: findColIdx(headers, 'Дата начала'),
          deadline: findColIdx(headers, 'Срок', 'Срок завершения'),
          topic: findColIdx(headers, 'Тема'),
          department: findColIdx(headers, 'ЦИО'),
          effects: findColIdx(headers, 'Эффекты'),
          laborPlan: findColIdx(headers, 'высвобожден', 'трудозатрат'),
          reductionPlan: findColIdx(headers, 'сокращение'),
          fot: findColIdx(headers, 'ФОТ', 'фонд оплаты труда'),
          infra: findColIdx(headers, 'ЦОД', 'инфра'),
          direct: findColIdx(headers, 'Прямые', 'прямые затраты'),
          totalCost: findColIdx(headers, 'Всего затраты', 'всего'),
          mingos: findColIdx(headers, 'Мингос', 'Реализовано Мингос'),
          effectType: findColIdx(headers, 'Тип эффекта'),
          effectAmount: findColIdx(headers, 'Сумма эффекта'),
          createdDate: findColIdx(headers, 'Дата создания', 'Создано', 'created'),
          updatedDate: findColIdx(headers, 'Дата изменения', 'Обновлено', 'updated'),
        };

        console.log('[XLSX] Date columns — createdDate idx:', colIdx.createdDate, 'updatedDate idx:', colIdx.updatedDate);
        console.log('[XLSX] Headers:', headers.slice(0, 20));

        const projects: Project[] = [];
        const seenIds = new Set<number>();
        let idx = 1;

        for (let i = 1; i < rows.length; i++) {
          const row = rows[i];
          if (!row || row.every(cell => cell === '' || cell == null)) continue;

          const rowNumber = origin.r + i + 1;
          const id = sourceId(row[colIdx.id], 'РМ', rowNumber);
          if (seenIds.has(id)) throw new Error(`Дубликат ID ${id} в файле РМ, строка ${rowNumber}`);
          seenIds.add(id);

          const name = colIdx.name >= 0 ? safeStr(row[colIdx.name]) : '';
          if (!name) throw new Error(`Не найдено название проекта в файле РМ, строка ${rowNumber}`);

          const startAddress = colIdx.startDate >= 0 ? XLSX.utils.encode_cell({ r: origin.r + i, c: origin.c + colIdx.startDate }) : '';
          if (startAddress && sheet[startAddress]?.t === 'e') throw new Error(`Ошибка в ячейке дата начала ${sheet[startAddress].w || ''} в файле РМ, строка ${rowNumber}`);
          const rawStartDate = colIdx.startDate >= 0 ? row[colIdx.startDate] : '';
          let startDate = safeStr(rawStartDate);
          if (typedDates.has(startAddress)) {
            const literal = typedDates.get(startAddress)!;
            startDate = formatStartDate(literal);
            if (!/^\d{2}\.\d{2}\.\d{4}$/.test(startDate)) throw new Error(`Недопустимая дата начала ${literal} в файле РМ, строка ${rowNumber}`);
          } else if (typeof rawStartDate === 'number') {
            const converted = excelDate(rawStartDate, date1904);
            if (converted === null) throw new Error(`Недопустимая дата начала ${rawStartDate} в файле РМ, строка ${rowNumber}`);
            startDate = converted;
          } else if (typeof rawStartDate === 'string' && isExcelDateText(rawStartDate)) {
            const converted = excelDateText(rawStartDate, date1904);
            if (converted === null) throw new Error(`Недопустимая дата начала ${rawStartDate} в файле РМ, строка ${rowNumber}`);
            startDate = converted;
          }

          const effectsText = colIdx.effects >= 0 ? safeStr(row[colIdx.effects]) : '';
          const mingosRaw = colIdx.mingos >= 0 ? safeStr(row[colIdx.mingos]).toLowerCase() : '';

          let effectType = colIdx.effectType >= 0 ? safeStr(row[colIdx.effectType]) : '';
          let effectAmount = colIdx.effectAmount >= 0 ? safeFloat(row[colIdx.effectAmount]) : 0;

          if (!effectType && effectAmount === 0 && effectsText) {
            const parsed = parseEffects(effectsText);
            if (parsed.type && parsed.amount !== null && parsed.amount > 0) {
              effectType = parsed.type; effectAmount = parsed.amount;
            }
          }

          const raw: (string | number)[] = headers.map((_, c) => {
            const v = row[c];
            if (v === undefined || v === null || v === '') return '';
            if (typeof v === 'number') return v;
            return String(v);
          });

          if (typedDates.has(startAddress) || (date1904 && (typeof rawStartDate === 'number' || (typeof rawStartDate === 'string' && excelDateText(rawStartDate, true) !== null)))) raw[colIdx.startDate] = startDate;

          const fotRaw = colIdx.fot >= 0 ? safeFloat(row[colIdx.fot]) : 0;
          const infraRaw = colIdx.infra >= 0 ? safeFloat(row[colIdx.infra]) : 0;
          const directRaw = colIdx.direct >= 0 ? safeFloat(row[colIdx.direct]) : 0;
          const totalRaw = colIdx.totalCost >= 0 ? safeFloat(row[colIdx.totalCost]) : 0;
          const costTotal = totalRaw > 0 ? totalRaw : (fotRaw + infraRaw + directRaw);

          if (idx <= 4) {
            const rawC = colIdx.createdDate >= 0 ? row[colIdx.createdDate] : 'N/A';
            const rawU = colIdx.updatedDate >= 0 ? row[colIdx.updatedDate] : 'N/A';
            console.log(`[XLSX] #${idx} RAW created="${rawC}"(${typeof rawC}) updated="${rawU}"(${typeof rawU})`);
          }

          projects.push({
            id: idx++,
            link: `https://transformation.rm.mosreg.ru/#/issues/${Math.round(id)}`,
            name,
            topic: colIdx.topic >= 0 ? safeStr(row[colIdx.topic]) : '',
            department: colIdx.department >= 0 ? safeStr(row[colIdx.department]) : '',
            startDate,
            endDate: colIdx.deadline >= 0 ? safeStr(row[colIdx.deadline]) : '',
            effects: effectsText,
            effectType,
            effectAmount: Math.round(effectAmount * 10) / 10,
            laborRelease: 0, reductionPlan: 0,
            mingos: mingosRaw === 'да' || mingosRaw === 'yes' || mingosRaw === '1' || mingosRaw === 'true' ? 'Да' : 'Нет',
            costFOT: Math.round(fotRaw * 10) / 10,
            costDirect: Math.round(directRaw * 10) / 10,
            costInfra: Math.round(infraRaw * 10) / 10,
            costTotal: Math.round(costTotal * 10) / 10,
            economicEffect: 0, delta: 0,

            rmStatus: colIdx.status >= 0 ? safeStr(row[colIdx.status]) : '',
            createdDate: colIdx.createdDate >= 0 ? parseDate(row[colIdx.createdDate]) : '',
            updatedDate: colIdx.updatedDate >= 0 ? parseDate(row[colIdx.updatedDate]) : '',
            _raw: [...Array(origin.c).fill(''), ...raw],
          });
        }

        resolve({ records: projects, headers: [...Array(origin.c).fill(''), ...headers] });
      } catch (err) { reject(err); }
    };
    reader.onerror = () => reject(new Error('Ошибка чтения файла РМ'));
    reader.readAsArrayBuffer(file);
  });
}

function parseDBFile(file: File): Promise<Record<number, DBRecord>> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const wb = XLSX.read(data, { type: 'array' });
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }) as unknown[][];
        if (rows.length === 0) { resolve({}); return; }

        const headers = rows[0].map(h => safeStr(h));
        const field = (...names: string[]) => {
          const matches = headers.map((header, index) => ({ header: header.toLowerCase(), index }))
            .filter(({ header, index }) => index !== 13 && names.some(name => header.includes(name.toLowerCase())));
          if (matches.length > 1) throw new Error(`Неоднозначный заголовок ДБ: ${names[0]}`);
          return matches[0]?.index ?? -1;
        };
        const overall = (index: number, name: string) => {
          const expected = name.toLowerCase();
          const matches = headers.map((header, i) => header.toLowerCase() === expected ? i : -1).filter(i => i >= 0);
          if (matches.length !== 1 || matches[0] !== index) throw new Error(`Неоднозначный или неверный заголовок ДБ: ${name} (ожидается столбец ${index === 2 ? 'C' : 'D'})`);
          return index;
        };
        const c = {
          number: field('Порядковый номер'), claimed: overall(2, 'Заявлено к высвобождению всего'),
          laborRelease: overall(3, 'Факт высвобождения трудозатрат всего'), reductionPlan: field('сокращение план'),
          reductionActual: field('сокращение факт'), deadline: field('Срок реализации'),
          totalCost: field('Затраты'), status: field('Статус'), responsible: field('Ответственный'),
          department: field('Ведомство'), linkId: idColumn(headers, 13, 'ДБ', ['id задачи', 'id проекта', 'id', '#', '№']), leader: field('Руководство'),
          reductionDate: field('Дата сокращения'), releaseOther: field('Высвобождение прочее', 'Высвобождение Иные ЦИО'),
        };
        const missing = Object.entries(c).filter(([name, index]) => name !== 'linkId' && index < 0).map(([name]) => name);
        if (missing.length) throw new Error(`Не распознаны обязательные колонки ДБ: ${missing.join(', ')}`);
        const result: Record<number, DBRecord> = {};

        for (let i = 1; i < rows.length; i++) {
          const row = rows[i];
          if (!row || row.every(cell => cell === '' || cell == null)) continue;
          const idInt = sourceId(row[c.linkId], 'ДБ', i + 1);
          if (result[idInt]) throw new Error(`Дубликат ID ${idInt} в файле ДБ, строка ${i + 1}`);
          result[idInt] = {
            dbNumber: c.number >= 0 ? safeFloat(row[c.number]) : 0,
            dbLeader: c.leader >= 0 ? safeStr(row[c.leader]) : '',
            laborClaimed: releaseTotal(row[c.claimed], 'C', i + 1),
            laborRelease: releaseTotal(row[c.laborRelease], 'D', i + 1),
            reductionPlan: c.reductionPlan >= 0 ? safeFloat(row[c.reductionPlan]) : 0,
            reductionActual: c.reductionActual >= 0 ? safeFloat(row[c.reductionActual]) : 0,
            dbStatus: c.status >= 0 ? safeStr(row[c.status]) : '',
            deadline: c.deadline >= 0 ? safeStr(row[c.deadline]) : '',
            totalCost: c.totalCost >= 0 ? safeFloat(row[c.totalCost]) : 0,
            department: c.department >= 0 ? safeStr(row[c.department]) : '',
            dbResponsible: c.responsible >= 0 ? safeStr(row[c.responsible]) : '',
            releaseOther: c.releaseOther >= 0 ? safeFloat(row[c.releaseOther]) : 0,
            reductionDate: c.reductionDate >= 0 ? safeStr(row[c.reductionDate]) : '',
          };
        }
        resolve(result);
      } catch (err) { reject(err); }
    };
    reader.onerror = () => reject(new Error('Ошибка чтения файла ДБ'));
    reader.readAsArrayBuffer(file);
  });
}

export function parseAIFile(file: File): Promise<AIRecordMap> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const wb = XLSX.read(data, { type: 'array' });
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }) as unknown[][];
        if (rows.length === 0) { resolve({}); return; }

        const headers = rows[0].map(h => (h === undefined || h === null ? '' : String(h).trim()));
        const idIdx = findColIdx(headers, 'ID проекта', 'ID', '#', '№');
        const colNames: string[] = [];
        for (let c = 0; c < headers.length; c++) {
          if (c === idIdx) continue;
          colNames[c] = headers[c] || `Колонка ${c + 1}`;
        }

        if (idIdx < 0) throw new Error('Не распознана колонка ID в файле ИИ');
        const result: AIRecordMap = {};
        const seenIds = new Set<number>();
        for (let i = 1; i < rows.length; i++) {
          const row = rows[i];
          if (!row || row.every(cell => cell === '' || cell == null)) continue;
          const idInt = sourceId(row[idIdx], 'ИИ', i + 1);
          if (seenIds.has(idInt)) throw new Error(`Дубликат ID ${idInt} в файле ИИ, строка ${i + 1}`);
          seenIds.add(idInt);
          const analysis: AIAnalysis = {};
          for (let c = 0; c < headers.length; c++) {
            if (c === idIdx) continue;
            const colName = colNames[c];
            if (!colName) continue;
            const val = row[c];
            if (val !== undefined && val !== null && val !== '') analysis[colName] = String(val).trim();
          }
          if (Object.keys(analysis).length > 0) result[idInt] = analysis;
        }
        resolve(result);
      } catch (err) { reject(err); }
    };
    reader.onerror = () => reject(new Error('Ошибка чтения файла Аналитика ИИ'));
    reader.readAsArrayBuffer(file);
  });
}

export async function parseTwoXLSX(rmFile: File, dbFile: File, aiFile?: File): Promise<ParseResult & { aiData: AIRecordMap }> {
  try {
    const [rmResult, dbData, aiData] = await Promise.all([
      parseRMFile(rmFile), parseDBFile(dbFile),
      aiFile ? parseAIFile(aiFile) : Promise.resolve({} as AIRecordMap),
    ]);

    if (rmResult.records.length === 0) return { projects: [], error: 'Файл РМ не содержит данных', aiData: {} };

    const dbKeys = new Set(Object.keys(dbData).map(Number));
    const projects = rmResult.records
      .map(rm => {
        const linkMatch = rm.link.match(/\/issues\/(\d+)/);
        const origId = linkMatch ? Number(linkMatch[1]) : 0;
        return { rm, origId, hasDb: origId > 0 && dbKeys.has(origId) };
      })
      .filter(({ hasDb }) => hasDb)
      .map(({ rm, origId }, idx) => {
        const db = dbData[origId];
        const laborClaimed = db.laborClaimed;
        const reductionPlan = db.reductionPlan;
        const totalCost = db.totalCost;
        const economicEffect = laborClaimed * 3.4 + rm.effectAmount;
        const delta = economicEffect - (totalCost / 1000);
        const aiAnalysis = origId > 0 ? aiData[origId] : undefined;

        let aiVerdict: string | undefined;
        let aiReasoning: string | undefined;
        if (aiAnalysis && Object.keys(aiAnalysis).length > 0) {
          aiVerdict = extractVerdictFromAI(aiAnalysis);
          if (aiVerdict !== 'Нет данных') aiReasoning = Object.entries(aiAnalysis).map(([k,v]) => `${k}: ${v}`).join('\n');
        }

        return {
          ...rm, id: idx + 1,
          laborRelease: db.laborRelease,
          reductionPlan: Math.round(reductionPlan * 10) / 10,
          costTotal: Math.round(totalCost * 10) / 10,
          economicEffect: Math.round(economicEffect * 10) / 10,
          delta: Math.round(delta * 10) / 10,
          department: db.department || rm.department,
          endDate: db.deadline || rm.endDate,
          dbStatus: db.dbStatus, dbLeader: db.dbLeader, dbResponsible: db.dbResponsible,
          laborClaimed,
          reductionActual: Math.round(db.reductionActual * 10) / 10,
          releaseOther: Math.round(db.releaseOther * 10) / 10,
          reductionDate: db.reductionDate,
          aiAnalysis, aiVerdict, aiReasoning,
        };
      });

    if (projects.length === 0) return { projects: [], error: 'Не найдено совпадений ID проектов в файлах РМ и ДБ. Данные дашборда не изменены.', aiData: {} };
    const acceptedAI: AIRecordMap = {};
    for (const project of projects) {
      const id = Number(project.link.match(/\/issues\/(\d+)/)?.[1]);
      if (aiData[id]) acceptedAI[id] = aiData[id];
    }
    return { projects, error: null, rmHeaders: rmResult.headers, aiData: acceptedAI };
  } catch (err) {
    return { projects: [], error: `Ошибка: ${err instanceof Error ? err.message : String(err)}`, aiData: {} };
  }
}

export async function validateLocalWorkbook(file: File, type: 'rm' | 'db' | 'ai'): Promise<{ ok: boolean; valid: boolean; headers: string[]; missing: string[]; message: string }> {
  try {
    if (type === 'rm') {
      const parsed = await parseRMFile(file);
      if (!parsed.records.length) throw new Error('Файл РМ не содержит данных');
      const missing = missingRMColumns(parsed.headers);
      if (missing.length) throw new Error(`Не распознаны обязательные колонки РМ: ${missing.join(', ')}`);
      return { ok: true, valid: true, headers: parsed.headers.map(String), missing: [], message: '✓ Структура и данные проверены локально' };
    }
    const parsed = type === 'db' ? await parseDBFile(file) : await parseAIFile(file);
    if (!Object.keys(parsed).length) throw new Error('Файл не содержит данных');
    return { ok: true, valid: true, headers: [], missing: [], message: '✓ Структура и данные проверены локально' };
  } catch (error) {
    return { ok: false, valid: false, headers: [], missing: [], message: error instanceof Error ? error.message : String(error) };
  }
}

function missingRMColumns(rawHeaders: (string | number)[]): string[] {
  const headers = rawHeaders.map(h => String(h).toLowerCase());
  const required = ['Проект', 'Тема', 'ЦИО', 'Статус', 'Дата начала', 'Срок', 'Эффекты', 'ФОТ', 'Мингос'];
  const missing = required.filter(name => !headers.some(h => h.includes(name.toLowerCase())));
  if (findColIdx(headers, 'Дата создания', 'Создано', 'created') < 0) missing.push('Дата создания');
  if (findColIdx(headers, 'Дата изменения', 'Обновлено', 'updated') < 0) missing.push('Дата изменения');
  if (!headers.some(h => h.includes('инфра') || h.includes('цод'))) missing.push('Инфра');
  if (!headers.some(h => h.includes('прямые'))) missing.push('Прямые затраты');
  return missing;
}

export async function synchronizeImport(
  rmFile: File, dbFile: File, aiFile: File | undefined,
  actions: {
    upload: (projects: Project[], aiData: AIRecordMap) => Promise<{ ok: boolean; message: string }>;
    read: () => Promise<Project[]>;
    apply: (projects: Project[], headers: (string | number)[]) => void;
  },
): Promise<{ error?: string; message?: string }> {
  const result = await parseTwoXLSX(rmFile, dbFile, aiFile);
  if (result.error || !result.projects.length) return { error: result.error || 'Нет проектов для импорта' };
  const missing = missingRMColumns(result.rmHeaders || []);
  if (missing.length) return { error: `Не распознаны обязательные колонки РМ: ${missing.join(', ')}` };
  try {
    const saved = await actions.upload(result.projects, result.aiData);
    if (!saved.ok) {
      try {
        const current = await actions.read();
        return { error: `${saved.message}. Текущий серверный набор: ${current.length} проектов; результат записи не подтверждён. Проверьте данные сервера перед повтором.` };
      } catch {
        return { error: `${saved.message}. Серверный набор недоступен; результат записи неизвестен. Проверьте данные сервера перед повтором.` };
      }
    }
    const confirmed = await actions.read();
    const ids = (projects: Project[]) => projects.map(p => p.link.match(/\/issues\/(\d+)/)?.[1] ?? '').sort();
    if (confirmed.length !== result.projects.length || JSON.stringify(ids(confirmed)) !== JSON.stringify(ids(result.projects))) {
      return { error: 'Серверный набор не совпадает с загруженным. Проверьте данные сервера перед повтором.' };
    }
    const importedById = new Map(result.projects.map(p => [p.link.match(/\/issues\/(\d+)/)?.[1], p]));
    const comparable: (keyof Project)[] = ['name', 'topic', 'department', 'startDate', 'endDate', 'effects', 'effectType', 'effectAmount', 'laborRelease', 'reductionPlan', 'mingos', 'costFOT', 'costDirect', 'costInfra', 'costTotal', 'economicEffect', 'delta', 'nonMaterialEffect', 'rmStatus', 'dbStatus', 'dbLeader', 'dbResponsible', 'laborClaimed', 'reductionActual', 'releaseOther', 'reductionDate', 'createdDate', 'updatedDate'];
    const same = confirmed.every(p => {
      const original = importedById.get(p.link.match(/\/issues\/(\d+)/)?.[1]);
      return original && comparable.every(key => original[key] == null || original[key] === (p[key] ?? '')) &&
        (!original.aiAnalysis || Object.entries(original.aiAnalysis).every(([key, value]) => p.aiAnalysis?.[key] === value)) &&
        (original.tags === undefined || original.tags === p.tags);
    });
    if (!same) return { error: 'Серверный набор не совпадает с загруженным по значениям. Проверьте данные сервера перед повтором.' };
    actions.apply(confirmed.map(p => ({ ...p, _raw: importedById.get(p.link.match(/\/issues\/(\d+)/)?.[1])?._raw })), result.rmHeaders || []);
    return { message: saved.message };
  } catch (err) {
    return { error: `Не удалось подтвердить сохранение: ${err instanceof Error ? err.message : String(err)}. Проверьте данные сервера перед повтором.` };
  }
}

let lastRMHeaders: (string | number)[] = [];
export function setRMHeaders(headers: (string | number)[]): void { lastRMHeaders = headers; }

export function exportEnrichedRM(projects: Project[], filename: string = 'РМ_с_эффектами.xlsx'): void {
  const hasRaw = projects.length > 0 && projects[0]._raw && projects[0]._raw!.length > 0;
  if (hasRaw) {
    const rawRows = projects.map(p => p._raw!);
    const colCount = Math.max(...rawRows.map(r => r.length), lastRMHeaders.length);
    const headerRow: (string | number)[] = [];
    for (let c = 0; c < colCount; c++) headerRow.push(lastRMHeaders[c] || '');
    headerRow.push('Тип эффекта', 'Сумма эффекта (млн руб.)');
    const dataRows = projects.map(p => {
      const row: (string | number)[] = [];
      const raw = p._raw!;
      for (let c = 0; c < colCount; c++) row.push(c < raw.length ? raw[c] : '');
      row.push(p.effectType || '', p.effectAmount || 0);
      return row;
    });
    const rows: (string | number)[][] = [headerRow, ...dataRows];
    const ws = XLSX.utils.aoa_to_sheet(rows);
    const totalCols = colCount + 2;
    ws['!ref'] = `A1:${XLSX.utils.encode_col(totalCols - 1)}${rows.length}`;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'РМ с эффектами');
    XLSX.writeFile(wb, filename);
  } else {
    const headers = ['ID','Проект','Тема','ЦИО','Дата начала','Срок','Эффекты','Мингос','ФОТ','Инфра','Прямые','Тип эффекта','Сумма эффекта (млн руб.)'];
    const rows: (string | number)[][] = [headers];
    projects.forEach(p => rows.push([p.id,p.name,p.topic,p.department,p.startDate,p.endDate,p.effects,p.mingos,p.costFOT,p.costInfra,p.costDirect,p.effectType||'',p.effectAmount||0]));
    const ws = XLSX.utils.aoa_to_sheet(rows);
    ws['!ref'] = `A1:M${rows.length}`;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'РМ с эффектами');
    XLSX.writeFile(wb, filename);
  }
}

export function exportFullReport(projects: Project[], filename: string = 'Отчет_по_проектам.xlsx'): void {
  const headers = ['Идентификатор','Проект','Статус','Руководство','ЦИО','Ответственный','Тема','Статус проекта','Мингос','Дата начала','Срок','Эффекты','ФОТ млн','ЦОД млн','Прямые млн','Затраты млн','Высвоб.план','Высвоб.факт','Сокр.план','Сокр.факт','Иные ЦИО','Дата сокр.','Дата создания','Дата изменения','Тип эффекта','Сумма эффекта','Фин.эфф.высвоб.','Фин.эфф.сокр.','Эфф.с высвоб.','Эфф.без высвоб.'];
  const rows: (string | number)[][] = [headers];
  projects.forEach(p => {
    const m = p.link.match(/\/issues\/(\d+)/);
    rows.push([
      m?Number(m[1]):p.id, p.name, p.dbStatus||'', p.dbLeader||'', p.department, p.dbResponsible||'', p.topic, p.rmStatus||'', p.mingos,
      p.startDate, p.endDate, p.effects, p.costFOT/1000, p.costInfra/1000, p.costDirect/1000, p.costTotal/1000,
      p.laborClaimed||0, p.laborRelease||0, p.reductionPlan||0, p.reductionActual||0, p.releaseOther||0, p.reductionDate||'',
      p.createdDate||'', p.updatedDate||'',
      p.effectType||'', p.effectAmount||0, (p.laborClaimed||0)*3.4, (p.reductionPlan||0)*3.4,
      (p.laborClaimed||0)*3.4+(p.effectAmount||0)-p.costTotal/1000,
      (p.reductionPlan||0)*3.4+(p.effectAmount||0)-p.costTotal/1000,
    ]);
  });
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!ref'] = `A1:${XLSX.utils.encode_col(headers.length-1)}${rows.length}`;
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Отчет');
  XLSX.writeFile(wb, filename);
}

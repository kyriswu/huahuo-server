import ExcelJS from 'exceljs';
import type { ImportRow } from '../../../src/modules/system-tags/plan.js';

const headers = ['一级标签', '二级标签', '三级标签', '标签编码', '排序', '说明'];
const fields = ['category', 'topic', 'subtopic', 'code', 'sortOrder', 'description'] as const;
const aliases = new Map([['大类', '一级标签'], ['一级大类', '一级标签'], ['二级主题', '二级标签'],
  ['细分主题', '二级标签'], ['三级主题', '三级标签'], ['编码', '标签编码'], ['描述', '说明']]);

export async function makeTemplate() {
  const book = new ExcelJS.Workbook();
  for (const name of ['系统标签', '填写示例']) {
    const sheet = book.addWorksheet(name, {views: [{state: 'frozen', ySplit: 1}]});
    sheet.columns = headers.map((header, i) => ({header, width: [20, 22, 24, 30, 12, 60][i]}));
    sheet.getRow(1).height = 28;
    sheet.getRow(1).eachCell(cell => {
      cell.font = {bold: true, color: {argb: 'FFFFFFFF'}};
      cell.fill = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FF874D30'}};
      cell.alignment = {vertical: 'middle', horizontal: 'center'};
    });
    sheet.getColumn(4).numFmt = '@';
    if (name === '填写示例') {
      sheet.addRows([
        ['科技数码', '', '', 'technology', 1, '只填一级标签时，编码、排序和说明对应一级标签。'],
        ['科技数码', '人工智能', '', 'ai', 1, '只填前两级时，这一行配置二级标签。'],
        ['科技数码', '人工智能', '大语言模型', 'llm', 1, '每行一个标签，请重复填写完整路径。'],
        ['科技数码', '人工智能', '智能体', '', 2, '编码留空时系统自动生成。'],
        ['汽车', '智能驾驶', '自动泊车', '', '', '缺少的上级会自动创建，无需单独列出。'],
      ]);
      sheet.eachRow((row, i) => { if (i > 1) row.height = 22; });
    }
  }
  return new Uint8Array(await book.xlsx.writeBuffer());
}

export class WorkbookError extends Error {}

function cellText(cell: ExcelJS.Cell, row: number) {
  const value = cell.value;
  if (value == null) return '';
  if (cell.isMerged || (typeof value !== 'string' && typeof value !== 'number' &&
      !(typeof value === 'object' && 'richText' in value))) {
    throw new WorkbookError(`第 ${row} 行含公式、合并单元格或非文本内容，请转成普通文本后重试。`);
  }
  const text = cell.text.trim();
  if (text.length > 1024) throw new WorkbookError(`第 ${row} 行单元格过长，请缩短至 1024 个字符以内。`);
  return text;
}

export async function readWorkbook(bytes: ArrayBuffer): Promise<ImportRow[]> {
  if (!bytes.byteLength || bytes.byteLength > 1024 * 1024) throw new WorkbookError('请选择不超过 1 MB 的非空 Excel 文件。');
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(bytes, {ignoreNodes: ['dataValidations', 'conditionalFormatting', 'drawing', 'picture']});
  } catch {
    throw new WorkbookError('无法读取工作簿，请使用未加密的 .xlsx 文件。');
  }
  const sheet = book.worksheets[0];
  if (!sheet || sheet.name === '填写示例' || sheet.state !== 'visible') throw new WorkbookError('请把待导入的标签放在第一张可见工作表。');
  const columns = new Map<number, typeof fields[number]>();
  const used = new Set<string>();
  sheet.getRow(1).eachCell((cell, i) => {
    const name = cellText(cell, 1);
    if (!name) return;
    const field = fields[headers.indexOf(aliases.get(name) ?? name)];
    if (!field || used.has(field)) throw new WorkbookError(`第 ${i} 列的表头无法识别或重复，请按模板填写。`);
    columns.set(i, field);
    used.add(field);
  });
  if (!used.has('category') || !used.has('topic') || !used.has('subtopic')) throw new WorkbookError('第一行须包含“一级标签”“二级标签”“三级标签”三列表头，未用层级可留空。');
  const rows: ImportRow[] = [];
  sheet.eachRow((row, number) => {
    if (number === 1) return;
    const item: ImportRow = {row: number, category: ''};
    let populated = false;
    row.eachCell((cell, i) => {
      const text = cellText(cell, number);
      if (!text) return;
      const field = columns.get(i);
      if (!field) throw new WorkbookError(`第 ${number} 行的第 ${i} 列没有表头。`);
      item[field] = text;
      populated = true;
    });
    if (populated) rows.push(item);
    if (rows.length > 500) throw new WorkbookError('单次最多导入 500 行，请拆分文件。');
  });
  if (!rows.length) throw new WorkbookError('第一张工作表没有标签数据，请先填写模板。');
  return rows;
}

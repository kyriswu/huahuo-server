import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { planImport, type SystemTag } from '../../src/modules/system-tags/plan.js';
import { makeTemplate, readWorkbook } from '../../admin-ui/src/system-tags/workbook.js';

const root: SystemTag = {id:'one', parentId:null, name:'科技', code:'tech', enabled:true, sortOrder:0, description:null};
const topic = {...root, id:'two', parentId:'one', name:'人工智能', code:'ai'};

describe('system tag planning', () => {
  it('resolves an explicit parent following the first topic and counts only missing categories', () => {
    const plan = planImport([root, topic], [
      {row:2, category:' 财经 ', topic:'人工智能'}, {row:3, category:'财经', code:'finance'},
      {row:4, category:'体育', topic:'篮球'}, {row:5, category:'体育', topic:'足球'},
      {row:6, category:'科技', topic:'人工智能'}, {row:7, category:'体育', topic:'篮球'},
    ]);
    expect(plan.preview).toMatchObject({categories:2, topics:3, implicit:['体育'], skipped:2, errors:0});
    expect(plan.ordered[0]?.code).toBe('finance');
  });

  it('distinguishes full paths, infers both ancestors and rejects holes', () => {
    const result = planImport([root,topic], [
      {row:2,category:'科技',topic:'人工智能',subtopic:'智能体'},
      {row:3,category:'商业',topic:'人工智能',subtopic:'智能体'},
      {row:4,category:'商业',topic:'人工智能',subtopic:'大模型'},
      {row:5,category:'科技',subtopic:'跳级'},
    ]);
    expect(result.preview).toMatchObject({categories:1,topics:1,subtopics:3,errors:1,implicit:['商业','商业 / 人工智能']});
    expect(result.preview.lines[3]?.message).toContain('二级');
    expect(planImport([{...root,enabled:false},topic], [{row:2,category:'科技',topic:'人工智能',subtopic:'智能体'}]).preview.errors).toBe(1);
  });

  it('rejects collisions, invalid values, disabled parents and conflicting duplicate rows', () => {
    const plan = planImport([{...root,enabled:false},topic], [
      {row:2,category:'艺术',code:'ai'}, {row:3,category:'科技',topic:'工业'},
      {row:4,category:' ',topic:'孤立'}, {row:5,category:'科技',code:'changed'},
      {row:6,category:'设计',code:'OTHER'}, {row:7,category:'体育',sortOrder:'-1'},
      {row:8,category:'生活',code:'life'}, {row:9,category:'生活',code:'home'},
      {row:10,category:'艺术',code:'life'}, {row:11,category:'设计',description:'a'.repeat(501)},
    ]);
    expect(plan.preview.errors).toBe(9);
    expect(plan.preview.lines[7]?.message).toContain('8');
  });
});

async function bookFile(rows: unknown[][]) {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('标签');
  sheet.addRows(rows);
  return new Uint8Array(await book.xlsx.writeBuffer()).buffer;
}

async function catalogFile(change?: (sheet: ExcelJS.Worksheet) => void) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('分类速览').addRows([['一级标签','二级标签','三级标签'],['汇总','不可导入','甲、乙']]);
  const sheet = book.addWorksheet('三级标签');
  sheet.getCell('B2').value = '行业标签';
  sheet.getRow(7).values = [null, '一级标签','二级标签','三级标签','行业栏记录数','类型','原分类','原文用词举例','示例序号'];
  sheet.addRows([
    [null,'科技','智能科技','人工智能',172,'行业及细分领域','旧分类','原文',358],
    [null,null,null,'AI智能体',10],
    [null,null,'软件通信','软件服务',9],
    [null,'教育','技能培训','人工智能',8],
  ]);
  sheet.mergeCells('B8:B10');
  sheet.mergeCells('C8:C9');
  book.addWorksheet('其他回答').addRow(['不属于标签']);
  book.addWorksheet('原始填法').addRow(['不应提交']);
  change?.(sheet);
  return new Uint8Array(await book.xlsx.writeBuffer()).buffer;
}

describe('Excel tag intake', () => {
  it('reads the named Feishu detail sheet, expands merges, preserves sibling order and excludes survey data', async () => {
    const result = await readWorkbook(await catalogFile());
    expect(result).toEqual({sheetName:'三级标签',layout:'catalog',rows:[
      {row:8,category:'科技',topic:'智能科技',subtopic:'人工智能',sortOrder:'1'},
      {row:9,category:'科技',topic:'智能科技',subtopic:'AI智能体',sortOrder:'2'},
      {row:10,category:'科技',topic:'软件通信',subtopic:'软件服务',sortOrder:'1'},
      {row:11,category:'教育',topic:'技能培训',subtopic:'人工智能',sortOrder:'1'},
    ]});
    const plan = planImport([],result.rows);
    expect(plan.preview).toMatchObject({categories:2,topics:3,subtopics:4,errors:0});
    expect(plan.ordered.slice(0,5).map(item => item.sortOrder)).toEqual(['1','2','1','2','1']);
  });

  it('does not fill down unmerged blanks, accept formulas or silently use the summary', async () => {
    await expect(readWorkbook(await catalogFile(s=>{s.getCell('C11').value=null;}))).rejects.toThrow('第 11 行');
    await expect(readWorkbook(await catalogFile(s=>{s.getCell('C8').value={formula:'1+1',result:2};}))).rejects.toThrow('第 8 行');
    await expect(readWorkbook(await catalogFile(s=>{s.getCell('D7').value='未知';}))).rejects.toThrow('表头');
    await expect(readWorkbook(await catalogFile(s=>{s.state='hidden';}))).rejects.toThrow('隐藏');
    await expect(readWorkbook(await catalogFile(s=>{s.mergeCells('C10:C11');}))).rejects.toThrow('跨越');
    await expect(readWorkbook(await catalogFile(s=>{s.mergeCells('D8:D9');}))).rejects.toThrow('合并');
  });

  it('round-trips the template, ignores the example sheet, and preserves original row numbers', async () => {
    const template = await makeTemplate();
    await expect(readWorkbook(template.buffer)).rejects.toThrow('没有标签数据');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(template.buffer);
    const sheet = book.worksheets[0]!;
    sheet.addRow(['科技', 'AI', '智能体', 'ai', 0, ' 文字 ']);
    sheet.addRow([]);
    sheet.addRow(['科技', '芯片']);
    const {rows} = await readWorkbook(new Uint8Array(await book.xlsx.writeBuffer()).buffer);
    expect(rows).toEqual([{row:2,category:'科技',topic:'AI',subtopic:'智能体',code:'ai',sortOrder:'0',description:'文字'},
      {row:4,category:'科技',topic:'芯片'}]);
  });

  it('accepts a three-column worksheet in a different order', async () => {
    expect((await readWorkbook(await bookFile([['二级标签','三级标签','一级标签'],['机器人','','科技']]))).rows).toEqual([
      {row:2,category:'科技',topic:'机器人'},
    ]);
  });

  it('rejects ambiguous files, formulas and over-limit files', async () => {
    await expect(readWorkbook(await bookFile([['大类','大类']]))).rejects.toThrow('重复');
    await expect(readWorkbook(await bookFile([['一级标签','二级标签','三级标签'],['科技',{formula:'1+2',result:3}]]))).rejects.toThrow('第 2 行');
    await expect(readWorkbook(await bookFile([['一级标签','二级标签','三级标签'], ...Array(1001).fill(['科技','AI'])]))).rejects.toThrow('1000');
    await expect(readWorkbook(new ArrayBuffer(1024*1024+1))).rejects.toThrow('1 MB');
    await expect(readWorkbook(new ArrayBuffer(10))).rejects.toThrow('无法读取');
  });
});

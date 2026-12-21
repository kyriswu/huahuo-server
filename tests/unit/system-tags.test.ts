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

describe('Excel tag intake', () => {
  it('round-trips the template, ignores the example sheet, and preserves original row numbers', async () => {
    const template = await makeTemplate();
    await expect(readWorkbook(template.buffer)).rejects.toThrow('没有标签数据');
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(template.buffer);
    const sheet = book.worksheets[0]!;
    sheet.addRow(['科技', 'AI', '智能体', 'ai', 0, ' 文字 ']);
    sheet.addRow([]);
    sheet.addRow(['科技', '芯片']);
    const rows = await readWorkbook(new Uint8Array(await book.xlsx.writeBuffer()).buffer);
    expect(rows).toEqual([{row:2,category:'科技',topic:'AI',subtopic:'智能体',code:'ai',sortOrder:'0',description:'文字'},
      {row:4,category:'科技',topic:'芯片'}]);
  });

  it('accepts a three-column worksheet in a different order', async () => {
    expect(await readWorkbook(await bookFile([['二级标签','三级标签','一级标签'],['机器人','','科技']]))).toEqual([
      {row:2,category:'科技',topic:'机器人'},
    ]);
  });

  it('rejects ambiguous files, formulas and over-limit files', async () => {
    await expect(readWorkbook(await bookFile([['大类','大类']]))).rejects.toThrow('重复');
    await expect(readWorkbook(await bookFile([['一级标签','二级标签','三级标签'],['科技',{formula:'1+2',result:3}]]))).rejects.toThrow('第 2 行');
    await expect(readWorkbook(await bookFile([['一级标签','二级标签','三级标签'], ...Array(501).fill(['科技','AI'])]))).rejects.toThrow('500');
    await expect(readWorkbook(new ArrayBuffer(1024*1024+1))).rejects.toThrow('1 MB');
    await expect(readWorkbook(new ArrayBuffer(10))).rejects.toThrow('无法读取');
  });
});

import type { ImportRow } from '../../../src/modules/system-tags/plan';

function workbook<T>(input: ArrayBuffer | 'template'): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./excel.worker.ts', import.meta.url), {type: 'module'});
    const stop = () => { clearTimeout(timer); worker.terminate(); };
    const timer = setTimeout(() => { stop(); reject(new Error('处理超时，请精简工作簿。')); }, 15000);
    worker.onerror = () => { stop(); reject(new Error('Excel 组件加载失败，请刷新后重试。')); };
    worker.onmessage = ({data}) => {
      stop();
      if (data.message) reject(new Error(data.message));
      else resolve(data.result);
    };
    worker.postMessage(input);
  });
}

export async function parseFile(file: File) {
  if (!/\.xlsx$/i.test(file.name) || !file.size || file.size > 1024 * 1024) {
    throw new Error('请使用不超过 1 MB 的 .xlsx 文件。');
  }
  return workbook<ImportRow[]>(await file.arrayBuffer());
}

export async function downloadTemplate() {
  const bytes = await workbook<Uint8Array<ArrayBuffer>>('template');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));
  link.download = '系统标签导入模板.xlsx';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

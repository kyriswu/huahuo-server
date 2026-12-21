import { makeTemplate, readWorkbook, WorkbookError } from './workbook';

// Keep workbook parsing off the console thread. Never send the file to the server.
self.onmessage = async (event: MessageEvent<ArrayBuffer | 'template'>) => {
  try {
    const result = event.data === 'template' ? await makeTemplate() : await readWorkbook(event.data);
    self.postMessage({result});
  } catch (error) {
    self.postMessage({message: error instanceof WorkbookError ? error.message : '工作簿处理失败，请检查文件格式。'});
  }
};

import { configPartBytes } from '../../src/modules/app-configs/file-limits.js';
import type { ConfigRecord } from '../../src/modules/app-configs/template.js';
import { AdminApiError, adminRequest } from './session.js';

export type SessionProps = { csrfToken: string; onSessionExpired: () => void };
export function mutate<T>(path: string, session: SessionProps, body: unknown, method = 'PUT') {
  return adminRequest<T>(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrfToken },
    body: JSON.stringify(body),
  });
}
export function failure(error: unknown, session: SessionProps) {
  if (error instanceof AdminApiError) {
    if (error.status === 401) session.onSessionExpired();
    if (error.code === 'APP_CONFIG_TEMPLATE_INCOMPATIBLE')
      return '当前值与模板不匹配。请选择兼容的单值模板，复杂数据可使用 JSON 组件。';
    if (error.code === 'APP_CONFIG_TEMPLATE_IN_USE')
      return '模板正在使用，无法删除模板或改变已有字段结构。请重新加载模板列表。';
    if (error.code === 'APP_CONFIG_TEMPLATE_REQUIRED_FIELD')
      return '已有配置录入了数据，请取消新增字段的「必填」后再保存。';
    if (error.code === 'APP_CONFIG_TEMPLATE_CHANGED') return '模板已更新，请重新加载数据后再编辑。';
    if (error.status === 409) return '标识已存在或数据已更新，请重新加载后再试。';
    if (error.status === 413) return '数据或文件过大，请减小文件后重试。';
    if (error.code === 'APP_CONFIG_UPLOAD_INVALID') return '文件上传已失效，请重新保存。';
    if (error.status === 400) return '请检查字段、选项、上传格式和必填内容。';
    if (error.code === 'APP_CONFIG_FILE_UPLOAD_FAILED' || error.code?.includes('OSS'))
      return '文件上传失败，请检查存储服务。';
  }
  return '操作失败，请重试。';
}

type Revision = { revision: number; templateRevision: number };
export type RowFiles = { id: string; files: Map<string, File> };

function inlineFile(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]!);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function saveConfigRecords<T>(
  key: string, session: SessionProps, version: Revision, rows: ConfigRecord[], pending: RowFiles | undefined,
  progress: (message: string) => void, signal: AbortSignal
) {
  const path = 'app-configs/' + key;
  const uploads = path + '/uploads';
  const tickets = new Map<string, string>();
  const payload = rows.map(({ id, data, enabled }) => ({ id, data: { ...data }, enabled }));
  const edited = payload.find((r) => r.id === pending?.id);
  try {
    // Keep a bounded budget for all inline files together, even with many fields in one row.
    let inlineBudget = configPartBytes;
    if (pending && edited) {
      let index = 0;
      for (const [fieldKey, file] of pending.files) {
        signal.throwIfAborted();
        index++;
        if (file.size <= inlineBudget) {
          inlineBudget -= file.size;
          edited.data[fieldKey] = { filename: file.name, fileBase64: await inlineFile(file) };
          continue;
        }
        const prefix = '上传文件 ' + index + '/' + pending.files.size + ' · ';
        progress(prefix + '0%');
        const start = await mutate<{ ticket: string; partBytes: number }>(uploads, session, {
          ...version, rowId: edited.id, fieldKey, filename: file.name, size: file.size,
        }, 'POST');
        let ticket = start.ticket;
        for (let offset = 0; offset < file.size; offset += start.partBytes) {
          signal.throwIfAborted();
          const part = file.slice(offset, offset + start.partBytes);
          const result = await adminRequest<{ ticket: string }>(uploads, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-CSRF-Token': session.csrfToken,
              'X-Upload-Ticket': ticket,
            },
            body: part,
          });
          ticket = result.ticket;
          tickets.set(fieldKey, ticket);
          progress(prefix + Math.floor(100 * (offset + part.size) / file.size) + '%');
        }
        edited.data[fieldKey] = { uploadTicket: ticket };
      }
    }
    signal.throwIfAborted();
    progress('');
    return await mutate<T>(path + '/records', session, { ...version, rows: payload });
  } catch (error) {
    await Promise.allSettled([...tickets.values()].map(ticket => mutate(uploads, session, { ticket }, 'DELETE')));
    throw error;
  }
}

import { useEffect, useState } from 'react';

export interface AdminIdentity {
  canReadClientLogs?: boolean;
  username: string;
  role: 'operator' | 'superadmin';
}

export interface AdminSession {
  admin: AdminIdentity;
  csrfToken: string;
}

export interface Credentials {
  username: string;
  password: string;
}

type Envelope<T> = { success: true; data: T } | { success: false; error: { code: string } };

export class AdminApiError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(code ?? `ADMIN_HTTP_${status}`);
  }
}

export async function adminRequest<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`/admin/api/v1/${path}`, {
    credentials: 'same-origin',
    cache: 'no-store',
    ...options,
  });
  const result = await response.json().catch(() => null) as Envelope<T> | null;
  if (response.ok && result?.success === true) return result.data;
  const code = result?.success === false ? result.error.code : undefined;
  if (response.status === 403 && code === 'BUSINESS_ACCESS_DENIED') window.dispatchEvent(new Event('admin-access-denied'));
  throw new AdminApiError(response.status, code);
}

export function getSession(signal: AbortSignal) {
  return adminRequest<AdminSession>('me', { signal });
}

export function login(credentials: Credentials) {
  return adminRequest<AdminSession>('login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(credentials),
  });
}

export function logout(csrfToken: string) {
  return adminRequest<{ revoked: boolean }>('logout', {
    method: 'POST',
    headers: { 'X-CSRF-Token': csrfToken },
  });
}

export function useAdminRead<T>(path: string | null, revision: number, onSessionExpired: () => void, keepDataDuringRefresh = false) {
  const [state,setState] = useState<{path?:string;data?:T;error?:string;loading?:boolean}>({});
  useEffect(() => {
    if (!path) { setState({}); return; }
    const controller = new AbortController();
    setState(current => ({ path, loading: true, data: keepDataDuringRefresh && path === current.path ? current.data : undefined }));
    void adminRequest<T>(path,{signal:controller.signal}).then(data => {
      if (!controller.signal.aborted) setState({path,data});
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof AdminApiError && error.status === 401) onSessionExpired();
      else setState({path,error:error instanceof AdminApiError && error.status === 400
        ? '请检查查询条件和日期范围。' : '暂时无法读取记录。'});
    });
    return () => controller.abort();
  },[path,revision,onSessionExpired,keepDataDuringRefresh]);
  return state;
}

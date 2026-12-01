import { Alert, Button, ConfigProvider, Form, Input, Spin, type ThemeConfig } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { AdminApiError, adminRequest, getSession, login, logout, type AdminSession, type Credentials } from './session';
import { AdminConsole, Brand } from './console';
import './style.css';

function SignInFrame({ children }: { children: ReactNode }) {
  return (
    <main className="signin-layout">
      <div className="signin-brand-panel">
        <Brand />
        <svg className="signin-art" aria-hidden="true" viewBox="0 0 440 440" fill="none">
          <path className="signin-art-guide" d="M220 16v408M16 220h408" />
          <path className="signin-art-outline" d="M220 24 275 165l141 55-141 55-55 141-55-141L24 220l141-55 55-141Z" />
          <path className="signin-art-middle" d="M220 76c11 91 53 133 144 144-91 11-133 53-144 144-11-91-53-133-144-144 91-11 133-53 144-144Z" />
          <path className="signin-art-core" d="M220 129 246 194l65 26-65 26-26 65-26-65-65-26 65-26 26-65Z" />
          <circle className="signin-art-endpoints" cx="220" cy="24" r="3" />
          <circle className="signin-art-endpoints" cx="416" cy="220" r="3" />
          <circle className="signin-art-endpoints" cx="220" cy="416" r="3" />
          <circle className="signin-art-endpoints" cx="24" cy="220" r="3" />
        </svg>
      </div>
      <div className="signin-content">
        <div className="signin-inner">{children}</div>
      </div>
    </main>
  );
}

function loginError(error: unknown) {
  if (error instanceof AdminApiError) {
    if (error.status === 401) return '用户名或密码不正确。';
    if (error.status === 429) return '登录尝试过于频繁，请稍后再试。';
    if (error.code === 'CSRF_ORIGIN_INVALID') return '请通过配置的管理后台地址登录。';
  }
  return '暂时无法登录，请稍后再试。';
}

function SignIn({ onSignedIn, autoLogin }: { onSignedIn: (session: AdminSession) => void; autoLogin: boolean }) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();

  const [method, setMethod] = useState<'loading' | 'feishu' | 'password' | 'unavailable'>('loading');
  useEffect(() => {
    const controller = new AbortController();
    adminRequest<{ feishu: boolean }>('login-method', { signal: controller.signal }).then(
      settings => {
        if (controller.signal.aborted) return;
        setMethod(settings.feishu ? 'feishu' : 'password');
        if (settings.feishu && autoLogin && !new URLSearchParams(window.location.search).has('feishu')) {
          window.location.replace('/admin/api/v1/feishu/start');
        }
      },
      () => { if (!controller.signal.aborted) setMethod('unavailable'); },
    );
    return () => controller.abort();
  }, [autoLogin]);

  async function submit(credentials: Credentials) {
    setSubmitting(true);
    setError(undefined);
    try {
      onSignedIn(await login({ ...credentials, username: credentials.username.trim() }));
    } catch (cause) {
      setError(loginError(cause));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <SignInFrame>
      <div className="signin-heading">
        <h1>管理员登录</h1>
        <p>{method === 'feishu' ? '使用公司飞书账号登录' : method === 'password' ? '请使用分配给你的管理员账号登录' : '正在确认登录方式'}</p>
      </div>
      {error && <Alert className="mb-4" type="error" showIcon title={error} />}
      {method === 'feishu' && <>
        {new URLSearchParams(window.location.search).get('feishu') === 'failed' && <Alert className="mb-4" type="error" title="飞书登录未完成，请从此页重试。" />}
        {new URLSearchParams(window.location.search).get('feishu') === 'denied' && <Alert className="mb-4" type="warning" title="此账号没有本环境的后台权限，请联系花火 Auth 授权管理员。" />}
        <Button type="primary" size="large" block href="/admin/api/v1/feishu/start">使用飞书登录</Button>
      </>}
      {method === 'unavailable' && <Button onClick={() => window.location.reload()}>重新连接</Button>}
      {method === 'password' && <Form<Credentials> className="signin-form" layout="vertical" requiredMark={false} onFinish={submit}>
        <Form.Item name="username" label="用户名" rules={[{ required: true, whitespace: true, message: '请输入用户名。' }]}>
          <Input autoComplete="username" maxLength={64} size="large" />
        </Form.Item>
        <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码。' }]}>
          <Input.Password autoComplete="current-password" maxLength={128} size="large" />
        </Form.Item>
        <Button type="primary" htmlType="submit" size="large" block loading={submitting}>登录</Button>
      </Form>}
    </SignInFrame>
  );
}

type SessionState = { kind: 'loading' | 'unavailable' | 'signed-out' | 'denied' } | { kind: 'signed-in'; session: AdminSession };

function AdminApp() {
  const [state, setState] = useState<SessionState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [loggingOut, setLoggingOut] = useState(false);
  const [autoLogin, setAutoLogin] = useState(true);
  const [error, setError] = useState<string>();

  useEffect(() => {
    const denied = () => setState({kind: 'denied'});
    window.addEventListener('admin-access-denied', denied);
    return () => window.removeEventListener('admin-access-denied', denied);
  }, []);

  const sessionExpired = useCallback(() => setState({ kind: 'signed-out' }), []);

  useEffect(() => {
    const controller = new AbortController();
    getSession(controller.signal).then(
      session => { if (!controller.signal.aborted) setState({ kind: 'signed-in', session }); },
      cause => {
        if (controller.signal.aborted) return;
        if (cause instanceof AdminApiError && cause.code === 'BUSINESS_ACCESS_DENIED') {
          setState({ kind: 'denied' }); return;
        }
        setState({ kind: cause instanceof AdminApiError && cause.status === 401 ? 'signed-out' : 'unavailable' });
      },
    );
    return () => controller.abort();
  }, [attempt]);

  async function signOut(session: AdminSession) {
    setLoggingOut(true);
    setError(undefined);
    try {
      await logout(session.csrfToken);
      setAutoLogin(false);
      setState({ kind: 'signed-out' });
    } catch (cause) {
      if (cause instanceof AdminApiError && cause.status === 401) {
        setAutoLogin(false);
        setState({ kind: 'signed-out' });
      }
      else setError('暂时无法退出，请重试。');
    } finally {
      setLoggingOut(false);
    }
  }

  if (state.kind === 'signed-in') {
    return <AdminConsole admin={state.session.admin} csrfToken={state.session.csrfToken} onLogout={() => void signOut(state.session)} loggingOut={loggingOut} error={error} onSessionExpired={sessionExpired} />;
  }
  if (state.kind === 'signed-out') {
    return <SignIn autoLogin={autoLogin} onSignedIn={session => setState({ kind: 'signed-in', session })} />;
  }
  if (state.kind === 'denied') {
    return <SignInFrame><h1>暂无后台权限</h1><p>请联系花火 Auth 授权管理员。调整后可重新检查。</p><Button onClick={() => setAttempt(current => current + 1)}>重新检查</Button></SignInFrame>;
  }
  if (state.kind === 'unavailable') {
    return (
      <SignInFrame>
        <div className="signin-heading"><h1>暂时无法连接</h1></div>
        <Alert type="error" showIcon title="请检查连接后重试。" />
        <Button className="mt-4" onClick={() => {
          setState({ kind: 'loading' });
          setAttempt(current => current + 1);
        }}>重试</Button>
      </SignInFrame>
    );
  }
  return <SignInFrame><p role="status" className="flex items-center gap-3 text-sm text-console-muted"><Spin size="small" />正在检查登录状态</p></SignInFrame>;
}

const root = document.getElementById('root');
if (!root) throw new Error('Admin UI root is missing');

const controlBorder = '#938a7e';

const theme: ThemeConfig = {
  token: {
    colorPrimary: '#a33f2b',
    colorPrimaryHover: '#893322',
    colorPrimaryActive: '#742a1b',
    colorPrimaryBg: '#f8eae5',
    colorText: '#252320',
    colorTextSecondary: '#625e57',
    colorTextPlaceholder: '#6c665e',
    colorBorder: '#d9d4cb',
    colorBorderSecondary: '#e7e2da',
    colorBgLayout: '#f6f5f2',
    colorFillAlter: '#f6f5f2',
    colorSuccess: '#287050',
    colorWarning: '#8c581d',
    colorError: '#ae392c',
    borderRadius: 8,
    controlHeight: 36,
    controlHeightLG: 46,
    controlHeightSM: 28,
    fontSize: 14,
    fontFamily: 'inherit',
  },
  components: {
    Button: { primaryShadow: 'none', defaultShadow: 'none' },
    Input: { colorBorder: controlBorder, activeBorderColor: '#a33f2b', hoverBorderColor: '#746b60', activeShadow: '0 0 0 2px #a33f2b22' },
    InputNumber: { colorBorder: controlBorder },
    Select: { colorBorder: controlBorder },
  },
};

createRoot(root).render(
  <ConfigProvider locale={zhCN} theme={theme} button={{ autoInsertSpace: false }}>
    <AdminApp />
  </ConfigProvider>,
);

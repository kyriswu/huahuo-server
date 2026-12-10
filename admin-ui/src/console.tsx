import { Alert, Button } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { AiTemplatesPage } from './ai-templates';
import { AppConfigsPage } from './app-configs';
import { ConfigurationPage } from './configuration';
import { HomeBannersPage } from './home-banners';
import { Icon } from './icons';
import { RedemptionCodesPage } from './redemption-codes';
import type { AdminIdentity } from './session';
import { UserManagement } from './users';

const sidebarPreferenceKey = 'huahuo.admin.sidebar.collapsed';

const pages = {
  users: { label: '用户管理', icon: 'users' },
  'redemption-codes': { label: '兑换码管理', icon: 'ticket' },
  configuration: { label: '运行配置', icon: 'settings' },
  'ai-templates': { label: 'AI 模板配置', icon: 'template' },
  'home-banners': { label: '首页轮播图', icon: 'image' },
  'app-configs': { label: 'App 展示配置', icon: 'phone' },
} as const;

type AdminPage = keyof typeof pages;

function currentPage(): AdminPage {
  const hash = window.location.hash.slice(1);
  return Object.hasOwn(pages, hash) ? hash as AdminPage : 'users';
}

function readSidebarPreference() {
  try {
    return localStorage.getItem(sidebarPreferenceKey) === 'true';
  } catch {
    return false;
  }
}

export function Brand() {
  return (
    <div className="console-brand">
      <span className="brand-mark">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" width="20" height="20">
          <path d="M12 1.5 14.9 9.1 22.5 12l-7.6 2.9-2.9 7.6-2.9-7.6L1.5 12l7.6-2.9L12 1.5Z" />
        </svg>
      </span>
      <span className="brand-name">花火<span className="brand-qualifier">管理后台</span></span>
    </div>
  );
}

function WorkspaceNavigation({ page, canManageCodes }: { page: AdminPage; canManageCodes: boolean }) {
  return (
    <aside id="workspace-sidebar" className="console-sidebar">
      <div className="sidebar-brand"><Brand /></div>
      <nav aria-label="管理后台导航" className="console-nav">
        {Object.entries(pages).filter(([key]) => key !== 'redemption-codes' || canManageCodes).map(([key, { label, icon }]) => (
          <a key={key} href={`#${key}`} aria-current={page === key ? 'page' : undefined} title={label}>
            <Icon name={icon} />
            <span>{label}</span>
          </a>
        ))}
      </nav>
    </aside>
  );
}

interface AdminConsoleProps {
  csrfToken: string;
  admin: AdminIdentity;
  onLogout: () => void;
  loggingOut: boolean;
  error?: string;
  onSessionExpired: () => void;
}

export function AdminConsole({ admin, csrfToken, onLogout, loggingOut, error, onSessionExpired }: AdminConsoleProps) {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(readSidebarPreference);
  const [requestedPage, setRequestedPage] = useState(currentPage);
  const canManageCodes = admin.role === 'superadmin';
  const page = requestedPage === 'redemption-codes' && !canManageCodes ? 'users' : requestedPage;
  const content = useRef<HTMLElement>(null);

  useEffect(() => {
    function onHashChange() {
      setRequestedPage(currentPage());
      window.scrollTo(0, 0);
    }
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  function toggleSidebar() {
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    try {
      localStorage.setItem(sidebarPreferenceKey, String(next));
    } catch {
      // The control remains usable when browser storage is unavailable.
    }
  }

  const toggleLabel = sidebarCollapsed ? '展开侧栏' : '收起侧栏';

  return (
    <div className="console-shell" data-collapsed={sidebarCollapsed}>
      <a className="skip-link" href="#admin-main" onClick={event => {
        event.preventDefault();
        content.current?.focus();
      }}>跳到主要内容</a>
      <header className="console-topbar">
        <div className="topbar-brand"><Brand /></div>
        <div className="topbar-location">
          <Button type="text" className="sidebar-toggle" aria-controls="workspace-sidebar" aria-expanded={!sidebarCollapsed}
            aria-label={toggleLabel} title={toggleLabel} onClick={toggleSidebar} icon={<Icon name="sidebar" />} />
          <span className="topbar-workspace">管理后台</span>
          <span aria-hidden="true" className="topbar-slash">/</span>
          <span className="topbar-page">{pages[page].label}</span>
        </div>
        <div className="topbar-account">
          <div className="account-identity">
            <span className="account-mark" aria-hidden="true">{Array.from(admin.username.trim())[0]?.toUpperCase() || '管'}</span>
            <div className="account-details">
              <span className="account-name" title={admin.username}>{admin.username}</span>
              <span className="account-role">{admin.role === 'superadmin' ? '超级管理员' : '运营管理员'}</span>
            </div>
          </div>
          <Button type="text" className="logout-button" loading={loggingOut} onClick={onLogout} icon={<Icon name="logout" />}>退出登录</Button>
        </div>
      </header>

      <WorkspaceNavigation page={page} canManageCodes={canManageCodes} />

      <main id="admin-main" ref={content} tabIndex={-1} className="console-content">
        {error && <Alert type="error" showIcon title={error} />}
        {page === 'users' && <UserManagement onSessionExpired={onSessionExpired} />}
        {page === 'redemption-codes' && <RedemptionCodesPage csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'configuration' && <ConfigurationPage admin={admin} csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'ai-templates' && <AiTemplatesPage canEditPrompt={admin.role === 'superadmin' && !!csrfToken} csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'home-banners' && <HomeBannersPage csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'app-configs' && <AppConfigsPage csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
      </main>
    </div>
  );
}

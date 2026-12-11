import { Alert, Button } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { AiTemplatesPage } from './ai-templates';
import { AppConfigsPage } from './app-configs';
import brandMark from './brand/brand-mark.svg';
import { ConfigurationPage } from './configuration';
import { HomeBannersPage } from './home-banners';
import { Icon } from './icons';
import { RedemptionCodesPage } from './redemption-codes';
import type { AdminIdentity } from './session';
import { UserManagement } from './users';

const sidebarPreferenceKey = 'huahuo.admin.sidebar.collapsed';

const pages = {
  users: { label: '用户列表', icon: 'users' },
  'redemption-codes': { label: '兑换码管理', icon: 'ticket' },
  configuration: { label: '运行配置', icon: 'settings' },
  'ai-templates': { label: 'AI 模板配置', icon: 'template' },
  'home-banners': { label: '首页轮播图', icon: 'image' },
  'app-configs': { label: 'App 展示配置', icon: 'phone' },
} as const;

type AdminPage = keyof typeof pages;

const categories = [
  { id: 'users', label: '用户', heading: '用户管理', icon: 'users', pages: ['users'] },
  { id: 'operations', label: '运营', heading: '运营管理', icon: 'operations', pages: ['redemption-codes', 'home-banners', 'app-configs'] },
  { id: 'configuration', label: '配置', heading: '后台配置', icon: 'settings', pages: ['configuration', 'ai-templates'] },
] as const;

function canOpenPage(page: AdminPage, canManageCodes: boolean) {
  return page !== 'redemption-codes' || canManageCodes;
}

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
      <img className="brand-mark" src={brandMark} alt="" width={34} height={34} />
      <span className="brand-name">花火</span>
      <span className="brand-qualifier">管理后台</span>
    </div>
  );
}

type Category = typeof categories[number];

function CategoryNavigation({ category, page, canManageCodes }: {
  category: Category;
  page: AdminPage;
  canManageCodes: boolean;
}) {
  return (
    <nav aria-label="后台分类" className="console-category-nav">
      {categories.map(item => {
        const active = item.id === category.id;
        const target = active ? page : item.pages.find(key => canOpenPage(key, canManageCodes));
        if (!target) return null;
        return (
          <a key={item.id} href={`#${target}`} aria-current={active ? 'true' : undefined}>
            <Icon name={item.icon} size={21} />
            <span>{item.label}</span>
          </a>
        );
      })}
    </nav>
  );
}

function ModuleNavigation({ category, page, canManageCodes }: {
  category: Category;
  page: AdminPage;
  canManageCodes: boolean;
}) {
  return (
    <nav id="workspace-sidebar" aria-label={category.heading} className="console-module-nav">
      <p className="module-heading">{category.heading}</p>
      {category.pages.filter(key => canOpenPage(key, canManageCodes)).map(key => {
        const { label, icon } = pages[key];
        return (
          <a key={key} href={`#${key}`} aria-current={page === key ? 'page' : undefined} title={label}>
            <Icon name={icon} size={17} />
            <span className="module-label">{label}</span>
          </a>
        );
      })}
    </nav>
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
  const page = canOpenPage(requestedPage, canManageCodes) ? requestedPage : 'users';
  const category = categories.find(item => item.pages.some(key => key === page)) ?? categories[0];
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

  const toggleLabel = sidebarCollapsed ? '展开模块导航' : '收起模块导航';

  return (
    <div className="console-shell" data-collapsed={sidebarCollapsed}>
      <a className="skip-link" href="#admin-main" onClick={event => {
        event.preventDefault();
        content.current?.focus();
      }}>跳到主要内容</a>
      <header className="console-topbar">
        <div className="topbar-start">
          <Brand />
          <Button type="text" className="sidebar-toggle" aria-controls="workspace-sidebar" aria-expanded={!sidebarCollapsed}
            aria-label={toggleLabel} title={toggleLabel} onClick={toggleSidebar} icon={<Icon name="sidebar" />} />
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

      <CategoryNavigation category={category} page={page} canManageCodes={canManageCodes} />

      <div className="console-workspace">
        <aside className="console-sidebar">
          <ModuleNavigation category={category} page={page} canManageCodes={canManageCodes} />
        </aside>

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
    </div>
  );
}

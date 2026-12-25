import { Alert } from 'antd';
import { version } from '../../package.json';
import { lazy, Suspense, useEffect, useRef, useState, type MouseEventHandler } from 'react';
import { AiTemplatesPage } from './ai-templates';
import { AsrPodScheduling, AsrTranscriptionLogs } from './asr-logs';
import { ClientLogs } from './client-logs';
import { DocumentParseLogs } from './document-parse-logs';
import { DocumentParsePods } from './workload-pods';
import { AppConfigsPage } from './app-configs';
import { DefaultContentAssetsPage } from './default-content-assets';
import brandMark from './brand/brand-mark.svg';
import { LinkProvidersPage } from './link-providers';
import { ConfigurationPage } from './configuration';
import { Icon } from './icons';
import { TabStrip } from './navigation';
import { RedemptionCodesPage } from './redemption-codes';
import { useAdminRead, type AdminIdentity } from './session';
import type { ClientLogItem } from '../../src/contracts/client-logs';
import type { DiagnosticConfigView } from '../../src/contracts/diagnostics';
const DiagnosticsPanel = lazy(() => import('./diagnostics/panel'));
const KubernetesDashboardPage = lazy(() => import('./kubernetes-dashboard').then(module => ({ default: module.KubernetesDashboardPage })));
import { UserManagement } from './users';
import { SystemTagsPage } from './system-tags';
import { CollectionConfigPage } from './collection-config';
import { DiagnosticsLauncher, readDiagnosticsDock, rememberDiagnosticsDock } from './diagnostics/launcher';

const pages = {
  'client-logs': { label: '用户日志', icon: 'logs' },
  users: { label: '用户列表', icon: 'users' },
  'redemption-codes': { label: '兑换码管理', icon: 'ticket' },
  'system-tags': { label: '系统标签', icon: 'tag' },
  'collection-config': { label: '采集配置', icon: 'settings' },
  'link-providers': { label: '三方平台配置', icon: 'settings' },
  configuration: { label: '运行配置', icon: 'settings' },
  'ai-templates': { label: 'AI 模板配置', icon: 'template' },
  'app-configs': { label: 'App 内容配置', icon: 'phone' },
  'default-content-assets': { label: '新用户默认资产', icon: 'template' },
  'asr-transcriptions': { label: '语音转写', icon: 'logs' },
  'asr-pods': { label: 'Pod 调度', icon: 'logs' },
  'document-parse-logs': { label: '文档解析', icon: 'logs' },
  'document-parse-pods': { label: 'Pod 调度', icon: 'logs' },
  'kubernetes': { label: 'Kubernetes 运维', icon: 'operations' },
} as const;

type AdminPage = keyof typeof pages;

const pageParents: Partial<Record<AdminPage, AdminPage>> = {
  'asr-pods': 'asr-transcriptions',
  'document-parse-pods': 'document-parse-logs',
};

const categories = [
  { id: 'users', label: '用户', icon: 'users', pages: ['users'] },
  { id: 'operations', label: '运营', icon: 'operations', pages: ['redemption-codes'] },
  { id: 'external', label: '外部世界', icon: 'world', pages: ['system-tags', 'collection-config'] },
  { id: 'usage', label: '用量与日志', icon: 'logs', pages: ['asr-transcriptions', 'document-parse-logs', 'client-logs'] },
  { id: 'infrastructure', label: '运维', icon: 'operations', pages: ['kubernetes'] },
  { id: 'configuration', label: '配置', icon: 'settings', pages: ['configuration', 'app-configs', 'default-content-assets', 'link-providers', 'ai-templates'] },
] as const;

const mobileCategories = [
  ...categories.map(category => category.id === 'usage'
    ? { ...category, label: pages['asr-transcriptions'].label }
    : category),
  { id: 'client-logs', ...pages['client-logs'], pages: ['client-logs'] },
  { id: 'document-parse-logs', ...pages['document-parse-logs'], pages: ['document-parse-logs'] },
  { id: 'ai-templates', ...pages['ai-templates'], pages: ['ai-templates'] },
] as const;

const asrTabs = [
  { key: 'asr-transcriptions', label: '转写记录' },
  { key: 'asr-pods', label: pages['asr-pods'].label },
] as const;

const documentTabs = [
  { key: 'document-parse-logs', label: '解析记录' },
  { key: 'document-parse-pods', label: pages['document-parse-pods'].label },
] as const;

function canOpenPage(page: AdminPage, canManageCodes: boolean, canReadLogs: boolean) {
  if (page === 'client-logs') return canReadLogs;
  if (page === 'kubernetes') return canManageCodes;
  return page !== 'redemption-codes' || canManageCodes;
}

function currentPage(): AdminPage {
  const hash = window.location.hash.slice(1);
  return Object.hasOwn(pages, hash) ? hash as AdminPage : 'users';
}

export function Brand() {
  return (
    <div className="console-brand">
      <img className="brand-mark" src={brandMark} alt="" width={28} height={28} />
      <div>
        <span className="brand-name">花火</span>
        <span className="brand-qualifier">管理后台</span>
      </div>
    </div>
  );
}

function Sidebar({ page, modulePage, canManageCodes, canReadLogs, userCount, onPageLinkClick }: {
  page: AdminPage;
  modulePage: AdminPage;
  canManageCodes: boolean;
  canReadLogs: boolean;
  userCount?: number;
  onPageLinkClick: MouseEventHandler<HTMLAnchorElement>;
}) {
  return <>
    <div className="sidebar-brand"><Brand /></div>
    <nav aria-label="后台分类" className="console-nav">
      {categories.filter(category => category.pages.some(key => canOpenPage(key, canManageCodes, canReadLogs))).map(category => (
        <section key={category.id} aria-label={category.label}>
          <h2>{category.label}</h2>
          {category.pages.filter(key => canOpenPage(key, canManageCodes, canReadLogs)).map(key => (
            <a key={key} href={`#${key}`} onClick={onPageLinkClick}
              aria-current={modulePage === key ? (page === key ? 'page' : 'location') : undefined}>
              <Icon name={pages[key].icon} />
              <span>{pages[key].label}</span>
              {key === 'users' && userCount !== undefined && <span className="nav-count">{userCount}</span>}
            </a>
          ))}
        </section>
      ))}
    </nav>
    <footer className="sidebar-footer">v{version}</footer>
  </>;
}

function AccountMenu({ admin, onLogout, loggingOut }: Pick<AdminConsoleProps, 'admin' | 'onLogout' | 'loggingOut'>) {
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const logout = useRef<HTMLButtonElement>(null);
  const sheet = useRef<HTMLDialogElement>(null);
  const role = admin.role === 'superadmin' ? '超级管理员' : '运营管理员';
  const initial = Array.from(admin.username.trim())[0]?.toUpperCase() || '管';

  useEffect(() => {
    if (!open) return;
    const mobile = window.matchMedia('(width < 1024px)');
    if (mobile.matches) sheet.current?.showModal();

    function closeOutside(event: PointerEvent) {
      if (!mobile.matches && event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    }
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !mobile.matches) {
        setOpen(false);
        trigger.current?.focus();
      }
    }
    const closeOnResize = () => setOpen(false);
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    mobile.addEventListener('change', closeOnResize);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
      mobile.removeEventListener('change', closeOnResize);
    };
  }, [open]);

  return (
    <div ref={container} className="topbar-account">
      <button ref={trigger} type="button" className="account-trigger" aria-haspopup="true"
        aria-label={admin.username} aria-expanded={open} onClick={() => setOpen(current => !current)}
        onKeyDown={event => {
          if (event.key !== 'ArrowDown') return;
          event.preventDefault();
          setOpen(true);
          requestAnimationFrame(() => logout.current?.focus());
        }}>
        <span className="account-mark" aria-hidden="true">{initial}</span>
        <span className="account-name">{admin.username}</span>
        <span className="account-trigger-role">{role}</span>
        <Icon name="chevron" size={14} />
      </button>
      {open && <>
        <div className="account-menu">
          <p className="account-menu-role">{role}</p>
          <div role="menu" aria-label={admin.username} className="account-menu-actions">
            <button ref={logout} role="menuitem" type="button" className="account-logout" disabled={loggingOut} onClick={onLogout}>
              <Icon name="logout" size={16} /><span>退出登录</span>
            </button>
          </div>
        </div>
        <dialog ref={sheet} className="account-sheet" aria-label={admin.username}
          onClose={() => { setOpen(false); trigger.current?.focus(); }}
          onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}>
          <div className="account-sheet-body">
            <header className="account-sheet-identity">
              <span className="account-mark" aria-hidden="true">{initial}</span>
              <div><p className="account-name">{admin.username}</p><p className="account-menu-role">{role}</p></div>
            </header>
            <button type="button" className="account-logout" disabled={loggingOut} onClick={onLogout}>
              <Icon name="logout" size={16} /><span>退出登录</span>
            </button>
            <button type="button" className="account-cancel" onClick={() => sheet.current?.close()}>取消</button>
          </div>
        </dialog>
      </>}
    </div>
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
  const [userCount, setUserCount] = useState<number>();
  const [requestedPage, setRequestedPage] = useState(currentPage);
  const [hasUnsavedTemplateChanges, setHasUnsavedTemplateChanges] = useState(false);
  const [collectionDirty, setCollectionDirty] = useState(false);
  const canManageCodes = admin.role === 'superadmin';
  const canReadLogs = canManageCodes || admin.canReadClientLogs === true;
  const diagnostics = useAdminRead<DiagnosticConfigView>(canReadLogs ? 'diagnostics/config' : null, 0, onSessionExpired).data;
  const canDiagnose = diagnostics?.enabled === true && canReadLogs;
  const [diagnostic, setDiagnostic] = useState<{ open: boolean; revision: number; log?: ClientLogItem }>();
  const [dock, setDock] = useState(readDiagnosticsDock);
  const launcher = useRef<HTMLButtonElement>(null);
  function openDiagnostics(log?: ClientLogItem) {
    setDiagnostic(current => log ? { open: true, revision: (current?.revision ?? 0) + 1, log } :
      current ? { ...current, open: true } : { open: true, revision: 0 });
  }
  function closeDiagnostics() {
    setDiagnostic(current => current && { ...current, open: false });
    requestAnimationFrame(() => launcher.current?.focus());
  }
  const page = canOpenPage(requestedPage, canManageCodes, canReadLogs) ? requestedPage : 'users';
  const modulePage = pageParents[page] ?? page;
  const category = categories.find(item => item.pages.some(key => key === modulePage)) ?? categories[0];
  const mobileCategory = modulePage === 'ai-templates' || modulePage === 'document-parse-logs' || modulePage === 'client-logs' ? modulePage : category.id;
  const showAsrTabs = modulePage === 'asr-transcriptions';
  const showDocumentTabs = modulePage === 'document-parse-logs';
  const content = useRef<HTMLElement>(null);

  useEffect(() => {
    function onHashChange() {
      if (collectionDirty && currentPage() !== 'collection-config' && !window.confirm('采集配置还未保存，确认放弃修改并离开？')) {
        window.history.replaceState(null, '', '#collection-config');
        return;
      }
      setRequestedPage(currentPage());
      window.scrollTo(0, 0);
    }
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [collectionDirty]);

  const groupItems = category.pages.filter(key => key !== 'ai-templates' && canOpenPage(key, canManageCodes, canReadLogs))
    .map(key => ({ key, label: pages[key].label }));
  const onPageLinkClick: MouseEventHandler<HTMLAnchorElement> = event => {
    if (page !== 'ai-templates' || !hasUnsavedTemplateChanges || event.currentTarget.hash === '#ai-templates') return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!window.confirm('有未保存的修改。离开页面并放弃这些修改？')) event.preventDefault();
  };
  const sidebarProps = { page, modulePage, canManageCodes, canReadLogs, userCount, onPageLinkClick };
  return (
    <div className="console-shell">
      <a className="skip-link" href="#admin-main" onClick={event => {
        event.preventDefault();
        content.current?.focus();
      }}>跳到主要内容</a>
      <aside className="console-sidebar"><Sidebar {...sidebarProps} /></aside>
      <header className="console-topbar">
        <div className="topbar-start">
          <div className="mobile-brand"><Brand /></div>
          <nav className="console-breadcrumb" aria-label="当前位置">
            <span>{category.label}</span>
            <span aria-hidden="true">/</span>
            {modulePage !== page && <>
              <a href={`#${modulePage}`}>{pages[modulePage].label}</a>
              <span aria-hidden="true">/</span>
            </>}
            <strong aria-current="page">{pages[page].label}</strong>
          </nav>
        </div>
        <AccountMenu admin={admin} loggingOut={loggingOut} onLogout={onLogout} />
      </header>
      <nav className="mobile-tabbar" aria-label="后台分类">
        {mobileCategories.map(group => {
          const target = group.pages.find(key => canOpenPage(key, canManageCodes, canReadLogs));
          if (!target) return null;
          return <a key={group.id} href={`#${group.id === mobileCategory ? page : target}`}
            aria-current={group.id === mobileCategory ? 'page' : undefined} onClick={onPageLinkClick}>
            <Icon name={group.icon} size={20} /><span>{group.label}</span>
          </a>;
        })}
      </nav>
      <main id="admin-main" ref={content} tabIndex={-1} className="console-content"
        data-page={page} data-category={category.id}>
        {(mobileCategory === 'operations' || mobileCategory === 'external' || mobileCategory === 'configuration') && groupItems.length > 1 &&
          <TabStrip label={category.label} items={groupItems} value={page}
            onChange={key => { window.location.hash = key; }} />}
        {showAsrTabs &&
          <TabStrip label="语音转写" items={asrTabs} value={page} controls="asr-log-panel"
            onChange={key => { window.location.hash = key; }} />}
        {showDocumentTabs &&
          <TabStrip label="文档解析" items={documentTabs} value={page} controls="document-parse-panel"
            onChange={key => { window.location.hash = key; }} />}

        {error && <Alert type="error" showIcon title={error} />}
        {page === 'client-logs' && <ClientLogs onSessionExpired={onSessionExpired} onAnalyze={canDiagnose ? openDiagnostics : undefined} />}
        {page === 'kubernetes' && <Suspense fallback={<p role="status">正在打开 Kubernetes 运维…</p>}><KubernetesDashboardPage csrfToken={csrfToken} onSessionExpired={onSessionExpired} /></Suspense>}
        {page === 'users' && <UserManagement onSessionExpired={onSessionExpired} onUserCount={setUserCount} />}
        {page === 'redemption-codes' && <RedemptionCodesPage csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'system-tags' && <SystemTagsPage editable={admin.role === 'superadmin'} csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'collection-config' && <CollectionConfigPage editable={admin.role === 'superadmin'} csrfToken={csrfToken}
          onDirtyChange={setCollectionDirty} onSessionExpired={onSessionExpired} />}
        {page === 'link-providers' && <LinkProvidersPage editable={admin.role === 'superadmin'} csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'configuration' && <ConfigurationPage admin={admin} csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'ai-templates' && <AiTemplatesPage canEditPrompt={admin.role === 'superadmin' && !!csrfToken}
          csrfToken={csrfToken} onSessionExpired={onSessionExpired} onDirtyChange={setHasUnsavedTemplateChanges} />}
        {page === 'app-configs' && <AppConfigsPage csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {page === 'default-content-assets' && <DefaultContentAssetsPage csrfToken={csrfToken} onSessionExpired={onSessionExpired} />}
        {showDocumentTabs && (
          <div id="document-parse-panel" className="min-w-0" role="tabpanel" tabIndex={0}
            aria-label={documentTabs.find(tab => tab.key === page)?.label}>
            {page === 'document-parse-logs' && <DocumentParseLogs onSessionExpired={onSessionExpired} />}
            {page === 'document-parse-pods' && <DocumentParsePods onSessionExpired={onSessionExpired} />}
          </div>
        )}
        {showAsrTabs && (
          <div id="asr-log-panel" className="min-w-0" role="tabpanel" tabIndex={0}
            aria-label={asrTabs.find(tab => tab.key === page)?.label}>
            {page === 'asr-transcriptions' && <AsrTranscriptionLogs onSessionExpired={onSessionExpired} />}
            {page === 'asr-pods' && <AsrPodScheduling onSessionExpired={onSessionExpired} />}
          </div>
        )}
      </main>
      {canDiagnose && <>
        {!diagnostic?.open && <DiagnosticsLauncher buttonRef={launcher} position={dock} onOpen={() => openDiagnostics()}
          onPositionChange={position => { setDock(position); rememberDiagnosticsDock(position); }} />}
        {diagnostic && <Suspense fallback={<div className="diagnostics-loading" data-edge={dock.edge} role="status">正在打开排障助手…</div>}>
          <DiagnosticsPanel key={diagnostic.revision} initialLog={diagnostic.log} devTasks={diagnostics?.devTasks}
            csrfToken={csrfToken} open={diagnostic.open} edge={dock.edge} onClose={closeDiagnostics}
            onSessionExpired={onSessionExpired} />
        </Suspense>}
      </>}
    </div>
  );
}

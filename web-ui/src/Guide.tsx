import { useState } from 'react';

export const pages = { '/': '项目概览', '/services': '服务接入' } as const;

function Command({children}: {children: string}) {
  const [label, setLabel] = useState('复制');
  async function copy() {
    try {
      await navigator.clipboard.writeText(children);
      setLabel('已复制');
    } catch {
      setLabel('请手动复制');
    }
  }
  return <div className="command">
    <code>{children}</code>
    <button onClick={copy} onBlur={() => setLabel('复制')} aria-live="polite">{label}</button>
  </div>;
}

export function Guide({page}: {page: keyof typeof pages}) {
  if (page === '/services') return <>
    <p>花火 Web 通过现有网关访问 Server 和 Agent。下面列出计划接入的服务。</p>
    <h2>账号与会话</h2>
    <p>浏览器和桌面端分别登录，使用各自的 <code>clientId</code> 和 <code>web</code> 客户端类型。</p>
    <h2>网关路由</h2>
    <dl>
      <dt>/api/v1/</dt><dd>花火 Server 处理登录、工作区、资产和会话列表。</dd>
      <dt>/agent/api/</dt><dd>花火 Agent 处理对话生成和工具调用。</dd>
      <dt>/api/v1/app-events</dt><dd>订阅资产变化提示，重新连接后主动同步。</dd>
    </dl>
    <h2>本地验证</h2>
    <p>启动构建后的 Web 服务后，在命令行检查服务是否就绪。</p>
    <Command>curl http://127.0.0.1:3003/health/ready</Command>
  </>;

  return <>
    <p>花火的网页和桌面客户端共用一套 React 页面。修改页面后，浏览器和 Electron 会同步更新。</p>
    <h2>启动联调</h2>
    <p>在 huahuo-server 根目录安装依赖，启动 Web 开发服务和桌面窗口。</p>
    <Command>{'pnpm install --frozen-lockfile\npnpm --dir electron install --frozen-lockfile\npnpm dev:desktop'}</Command>
    <p>单独开发网页时运行 <code>pnpm dev:web-ui</code>。已有本地网页服务时，可运行 <code>pnpm --dir electron dev:client</code> 打开桌面窗口。</p>
    <h2>代码放在哪里</h2>
    <dl>
      <dt>web-ui/</dt><dd>两端共用的页面、交互与业务请求。</dd>
      <dt>electron/</dt><dd>在一个窗口中加载花火 Web。</dd>
      <dt>src/apps/web.ts</dt><dd>huahuo-web 服务，托管构建后的页面。</dd>
      <dt>h5-ui/</dt><dd>移动端内嵌页面、知识图谱、帮助与协议。</dd>
    </dl>
    <a className="next" href="/services">查看服务接入 <span aria-hidden="true">→</span></a>
  </>;
}

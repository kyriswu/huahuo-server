# 花火 Web 与 Electron

浏览器和 Electron 打开同一个 Web 地址。页面、路由、登录和业务请求都由 Web 负责。`electron/` 只创建一个窗口显示网页，关闭窗口即退出。安装包不包含 Web 页面，发布网页更新后，用户刷新即可看到新版本。

## 本地联调

在 `huahuo-server` 根目录使用 Node.js 26.11.0 和 pnpm 10.15.1。首次运行安装依赖。

```sh
pnpm install --frozen-lockfile
pnpm --dir electron install --frozen-lockfile
pnpm dev:desktop
```

以后只需 `pnpm dev:desktop`。它会启动 Vite 并打开桌面窗口。用浏览器访问 [本地网页](http://127.0.0.1:4175/)，修改 `web-ui/src/Guide.tsx` 后两端都会刷新。关窗时会同时停止这条命令启动的 Vite。

| 场景 | 在仓库根目录执行 |
| --- | --- |
| 只开发网页 | `pnpm dev:web-ui` |
| 已有 Web 服务，只开窗口 | `pnpm --dir electron dev:client` |
| 运行 Web 服务测试 | `pnpm exec vitest run tests/unit/web.test.ts` |
| 检查桌面应用的编译和网址限制 | `pnpm --dir electron test` |

`dev:client` 默认打开 `http://127.0.0.1:4175`。也可以通过环境变量 `HUAHUO_WEB_ORIGIN` 指向已经运行的网页。开发时允许本机 `127.0.0.1` 使用 HTTP。例如在 macOS 上直接打开下方的构建结果。

```sh
HUAHUO_WEB_ORIGIN=http://127.0.0.1:3003 pnpm --dir electron dev:client
```

预览已有知识图谱 H5 时，先运行 `pnpm dev:h5-ui`，然后在另一个终端指定开发入口。浏览器打开 [同一图谱页面](http://127.0.0.1:4174/knowledge-graph?mock=1)，即可使用现有的 300 节点模拟数据。

```sh
HUAHUO_WEB_ORIGIN=http://127.0.0.1:4174 HUAHUO_WEB_PATH='/knowledge-graph?mock=1' pnpm --dir electron dev:client
```

## 代码分工

- `web-ui/` 是共享的 React 页面，当前提供项目概览和服务接入示例。Web 构建无需 Electron 依赖。
- `electron/src/main.ts` 管理窗口，`links.ts` 校验站点地址。窗口只允许站内导航，禁用弹窗、下载和额外权限。页面在沙箱中运行，无法调用桌面接口。
- `src/apps/web.ts` 与 `src/entrypoints/web.ts` 提供 `huahuo-web` 服务。新增页面时更新 Web 前端与服务路由即可。
- `h5-ui/` 保留现有移动端内嵌页面、知识图谱、帮助和协议。

## 独立运行 huahuo-web

```sh
pnpm build
pnpm start:web
```

打开 [构建后的网页](http://127.0.0.1:3003/) 和 [就绪检查](http://127.0.0.1:3003/health/ready)。默认只监听本机，可通过 `HOST`、`PORT` 调整。若只修改静态页面，可用 `pnpm build:web-ui` 后运行 `pnpm dev:web`。本地 Compose 按需启用 `web` 配置组。

```sh
docker compose --env-file .env.compose.local.example --profile web up --build huahuo-web
```

## 打包与验收

先设置 `HUAHUO_WEB_ORIGIN` 为目标 Web 服务的 HTTPS 源地址，只包含协议、主机和可选端口。打包时将地址写入客户端。当前应用标识暂用 `cn.huahuo.desktop`。

- 在 macOS 运行 `pnpm --dir electron run dist:mac` 生成 DMG。
- 在 Windows 运行 `pnpm --dir electron run dist:win` 生成 NSIS 安装包。
- 仅检查打包目录时运行 `pnpm --dir electron run pack`。产物在 `electron/release/`。

桌面端使用花火 App 的 1254 × 1254 透明背景 Logo（`assets/home/chat_logo.png`），源图保存在 `electron/assets/icon.png`，开发版和安装包共用。

已在 macOS 验证桌面端与浏览器显示同一页面、站内导航、同步刷新、禁止弹窗与跨站导航、关窗退出。用占位地址检查了未签名的 macOS arm64 应用目录及图标。Compose 仅验证配置。Windows 尚未实机验证。发布前需确认正式地址、应用标识和签名。

import { fileURLToPath } from 'node:url';
import { defineConfig, normalizePath } from 'vite';

export default defineConfig({
  server: {host: '127.0.0.1', port: 4175, strictPort: true},
  plugins: [{
    name: 'huahuo-local-web',
    apply: 'serve',
    transformIndexHtml(html) {
      const icon = '../h5-ui/src/brand-logo.png';
      return html.replace(icon, '/@fs/' + normalizePath(fileURLToPath(new URL(icon, import.meta.url))));
    },
  }],
  build: {outDir: '../dist/web-ui', emptyOutDir: true},
});

import { defineConfig } from 'vite';

export default defineConfig({
  base: '/',
  server: { host: '127.0.0.1', port: 4174, strictPort: true },
  build: { outDir: '../dist/h5-ui', emptyOutDir: true },
});

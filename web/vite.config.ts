import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { APP_NAME } from './src/brand.ts';

/** Fills index.html's <title>, so the product name stays in brand.ts only. */
function appName(): Plugin {
  return { name: 'basalt-app-name', transformIndexHtml: (html) => html.replaceAll('%APP_NAME%', APP_NAME) };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), appName()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // No changeOrigin: the browser's Origin (http://localhost:5173) must reach the server unchanged,
      // because it refuses writes whose Origin differs from BASALT_PUBLIC_ORIGIN.
      '/api': { target: 'http://localhost:8080' },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Never inline assets as data: URIs: the server CSP has `font-src 'self'`, so an inlined font is blocked.
    assetsInlineLimit: 0,
  },
});

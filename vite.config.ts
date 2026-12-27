import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import pkg from './package.json' with { type: 'json' };

// The production build is emitted into dist/public and served by Fastify on port 5555.
// In development, Vite runs on 5173 and proxies /api to the backend.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    // Exposes the package.json version to the UI (shown in the sidebar).
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  publicDir: 'static',
  build: {
    outDir: 'dist/public',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react-router')) return 'router';
          if (id.includes('node_modules/react-dom') || id.includes('node_modules/react/')) return 'react-vendor';
          if (id.includes('node_modules/lucide-react')) return 'icons';
          return undefined;
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:5555',
    },
  },
});

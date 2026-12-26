import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ mode }) => {
  const isStatic = mode === 'static';
  return {
    base: './',
    plugins: [react(), tailwindcss()],
    define: {
      'import.meta.env.VITE_STATIC': JSON.stringify(isStatic ? 'true' : 'false'),
    },
    worker: {
      format: 'es',
    },
    build: {
      outDir: isStatic ? '../dist_static' : '../app_static',
      emptyOutDir: true,
      chunkSizeWarningLimit: 1200,
    },
    server: {
      host: '0.0.0.0',
      allowedHosts: true,
      proxy: {
        '/api': 'http://127.0.0.1:8000',
      },
    },
  };
});

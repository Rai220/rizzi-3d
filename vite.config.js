import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  appType: 'mpa',
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 4800,
    rollupOptions: {
      output: {
        manualChunks: {
          rapier: ['@dimforge/rapier3d-compat'],
          rendering: ['three', '@pixiv/three-vrm', '@pixiv/three-vrm-animation'],
        },
      },
    },
  },
});

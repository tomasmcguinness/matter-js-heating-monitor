import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The heating monitor server (server/) listens on 8080 by default. Override with
// HEATING_URL=http://host:port when the server runs elsewhere (a board's IP works too).
const target = process.env.HEATING_URL ?? 'http://localhost:8080'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': target,
      '/mcp': target,
      '/ws': {
        target: target.replace(/^http/, 'ws'),
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Same three fixed names as the firmware build, so both serve alike.
        entryFileNames: 'app.js',
        assetFileNames: 'app.css',
        chunkFileNames: 'chunk.js',
        manualChunks: undefined,
      },
    },
  },
})

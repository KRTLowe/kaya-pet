import { defineConfig } from 'vite'
export default defineConfig({
  build: {
    target: 'esnext',
    rollupOptions: {
      input: { main: 'index.html', quick: 'quick.html', sessions: 'sessions.html' },
    },
  },
  server: { port: 5173, strictPort: true },
  clearScreen: false,
})

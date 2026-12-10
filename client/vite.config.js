import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:5050' },
    // The lender lead list helpers are shared with the server (server/src/lender/leadView.js).
    fs: { allow: ['..'] },
  },
})

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  // Relative asset paths so the build works under any sub-path,
  // e.g. https://<user>.github.io/sideRift/
  base: './',
  server: {
    port: 5173,
  },
})

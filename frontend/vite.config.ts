import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    proxy: {
      '/api': 'http://localhost:5000',
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Keep lazy views' dependencies out of the initial bundle.
        manualChunks(id) {
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react'
          if (id.includes('/node_modules/axios/')) return 'vendor-axios'
          if (/node_modules\/(antd\/es\/table|rc-table)\//.test(id)) return 'vendor-table'
          if (/node_modules\/(antd\/es\/select|rc-select)\//.test(id)) return 'vendor-select'
          if (/node_modules\/(antd\/es\/image|rc-image)\//.test(id)) return 'vendor-image'
        },
      },
    },
  },
})

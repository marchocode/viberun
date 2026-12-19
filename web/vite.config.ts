import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwind from '@tailwindcss/vite'
export default defineConfig({server:{proxy:{'/api':process.env.VIBERUN_API||'http://127.0.0.1:8080'}},plugins:[vue(),tailwind()]})

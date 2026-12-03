import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootEnvDir = path.resolve(__dirname, '..');

export default defineConfig(({ mode }) => {
  // Load web/.env over repo-root .env so both separated and legacy root .env work locally.
  const env = { ...loadEnv(mode, rootEnvDir, ''), ...loadEnv(mode, __dirname, '') };
  const webPort = Number.parseInt(env.WEB_PORT || env.PORT, 10) || 3000;
  const apiPort = Number.parseInt(env.API_PORT, 10) || 3001;
  const apiUrl = (env.VITE_API_URL || env.API_URL || '').trim().replace(/\/+$/, '');

  return {
    plugins: [react(), tailwindcss()],
    define: {
      __API_PORT__: JSON.stringify(apiPort),
      __API_URL__: JSON.stringify(apiUrl),
    },
    server: {
      port: webPort,
    },
    preview: {
      port: webPort,
    },
  };
});

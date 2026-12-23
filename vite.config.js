import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';

export default defineConfig(({ mode }) => {
  const backend = process.env.KRIKBUZZ_DEV_API || 'http://127.0.0.1:4000';
  if (process.env.VERCEL === '1') {
    const { VITE_API_ORIGIN: url } = loadEnv(mode, process.cwd(), 'VITE_');
    if (!url || !url.startsWith('https://') || new URL(url).origin !== url.replace(/\/$/, '')) {
      throw new Error('Set VITE_API_ORIGIN to the public HTTPS backend origin in Vercel.');
    }
  }
  return {
    plugins: [react()],
    server: {
      proxy: {
        '/api': { target: backend },
        '/socket.io': { target: backend, ws: true },
        '/ws': { target: backend, ws: true }
      }
    }
  };
});

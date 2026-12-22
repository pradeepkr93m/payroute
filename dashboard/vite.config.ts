import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the dashboard runs on Vite and proxies API calls to the API.
const api = process.env.PAYROUTE_API ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/internal': api, '/v1': api } },
});

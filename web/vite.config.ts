import { defineConfig } from 'vite';

// `/rpc` is proxied to the local FHEVM node so the browser never needs CORS or a key.
const rpcProxy = { '/rpc': { target: 'http://127.0.0.1:8545', changeOrigin: true, rewrite: () => '/' } };

export default defineConfig({
  base: './',
  server: { proxy: rpcProxy },
  preview: { proxy: rpcProxy },
  build: { target: 'es2022', sourcemap: true },
});

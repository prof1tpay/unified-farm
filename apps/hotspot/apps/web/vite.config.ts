import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const api = { "/api": { target: "http://127.0.0.1:7300", ws: true, rewrite: (p: string) => p.replace(/^\/api/, "") } };

/**
 * Рабочий режим (vite preview, под launchd): строгая политика содержимого. Скрипты — только свои файлы,
 * страницу нельзя встроить в чужой сайт (clickjacking), картинки — свои и blob/data (скриншоты досье),
 * соединения — только свой origin (API через прокси /api и WebSocket экрана). Инлайн-стили нужны React-атрибутам style.
 */
const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "connect-src 'self' ws: wss:", "font-src 'self' data:", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

export default defineConfig({
  plugins: [react()],
  // lab.html — дизайн-лаборатория (Visual Capability Test), отдельная страница рядом с продуктом.
  build: { rollupOptions: { input: { main: "index.html", lab: "lab.html" } } },
  server: { host: "127.0.0.1", port: 7301, proxy: api },
  preview: {
    host: "127.0.0.1", port: 7301, proxy: api,
    headers: { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" },
  },
});

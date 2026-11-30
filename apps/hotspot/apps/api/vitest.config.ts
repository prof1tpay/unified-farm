import { defineConfig } from "vitest/config";
// Тесты делят одну тестовую базу и пересоздают схему — файлы гоняем последовательно.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], fileParallelism: false } });

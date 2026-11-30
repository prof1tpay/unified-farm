import pg from "pg";
import { migrate, MIGRATIONS_DIR } from "./migrate.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const pool = new pg.Pool({ connectionString: url });
const applied = await migrate(pool, MIGRATIONS_DIR);
console.log(applied.length ? `applied: ${applied.join(", ")}` : "up to date");
await pool.end();

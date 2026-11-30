import sqlite3
conn = sqlite3.connect("data/funnel.db")
conn.execute("DELETE FROM admin_sessions;")
conn.execute("DROP TABLE IF EXISTS admin_sessions;")
conn.execute("""
CREATE TABLE admin_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME
);
""")
conn.commit()
conn.close()
print("✅ Исправлено!")

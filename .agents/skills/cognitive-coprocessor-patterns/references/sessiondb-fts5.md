# `SessionDB` SQLite `WAL` Mode, `FTS5` Sanitization & Dependency Hygiene

Authoritative SQLite `WAL` initialization, `read_only=True` retrieval lifecycle, `sanitize_fts5_query` implementation, and `hermes/pyproject.toml` dependency rules.

## 1. `SessionDB` SQLite `WAL` Schema & `read_only=True` Lifecycle

Enable `PRAGMA journal_mode=WAL` when opening writable `state.db`, and use `read_only=True` (SQLite URI `mode=ro`) for pure retrieval queries so read paths never acquire write locks or mutate state.

```python
import re
import sqlite3
from pathlib import Path

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS session_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS session_turns_fts USING fts5(
  content,
  content='session_turns',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS session_turns_ai AFTER INSERT ON session_turns BEGIN
  INSERT INTO session_turns_fts(rowid, content) VALUES (new.id, new.content);
END;
"""


class SessionDB:
    def __init__(self, db_path: Path, read_only: bool = False) -> None:
        self.db_path = db_path
        self.read_only = read_only
        if read_only:
            uri = f"file:{db_path.resolve()}?mode=ro"
            self.conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
        else:
            self.conn = sqlite3.connect(db_path, check_same_thread=False)
            self.conn.execute("PRAGMA journal_mode=WAL;")
            self.conn.execute("PRAGMA synchronous=NORMAL;")
            self.conn.executescript(SCHEMA_SQL)

    def append_turn(self, chat_id: int, role: str, content: str, created_at: int) -> None:
        if self.read_only:
            raise PermissionError("Cannot append_turn on read_only=True SessionDB")
        with self.conn:
            self.conn.execute(
                "INSERT INTO session_turns (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)",
                (chat_id, role, content, created_at),
            )

    def count_turns(self, chat_id: int) -> int:
        row = self.conn.execute(
            "SELECT COUNT(*) FROM session_turns WHERE chat_id = ?",
            (chat_id,),
        ).fetchone()
        return int(row[0]) if row else 0
```

## 2. `sanitize_fts5_query` & Safe `FTS5` Recall

Raw user input containing `"`, `*`, `^`, `-`, `NEAR`, `AND`, `OR`, or `NOT` triggers `sqlite3.OperationalError: fts5: syntax error` when passed directly to `MATCH`. Tokenize alphanumeric terms and wrap each token in double quotes:

```python
def sanitize_fts5_query(raw: str) -> str:
    tokens = re.findall(r"[0-9A-Za-z_]+", raw)
    if not tokens:
        return ""
    return " ".join(f'"{tok}"' for tok in tokens[:12])


def search_turns(db: SessionDB, chat_id: int, raw_query: str) -> list[str]:
    safe_query = sanitize_fts5_query(raw_query)
    if not safe_query:
        return []
    rows = db.conn.execute(
        """
        SELECT t.content
        FROM session_turns_fts f
        JOIN session_turns t ON t.id = f.rowid
        WHERE t.chat_id = ? AND session_turns_fts MATCH ?
        ORDER BY rank
        LIMIT 5
        """,
        (chat_id, safe_query),
    ).fetchall()
    return [row[0] for row in rows]
```

### FTS5 Sanitization Matrix

| Raw User Input | Sanitized `MATCH` Query | Outcome |
| :--- | :--- | :--- |
| `kopi argopuro "v60*` | `"kopi" "argopuro" "v60"` | Safe phrase-token search; no `fts5: syntax error` |
| `NOT OR NEAR ^` | `"NOT" "OR" "NEAR"` | Quoted as literal words, not FTS5 operators |
| `!!! ???` | `""` | Short-circuits before querying SQLite |

## 3. `hermes/pyproject.toml` Dependency Allowlist

Keep `hermes/pyproject.toml` minimal and deterministic:

```toml
[project]
name = "rkb-hermes"
version = "0.1.0"
requires-python = ">=3.11"
dependencies = [
  "fastapi>=0.115.0",
  "pydantic>=2.9.0",
  "uvicorn>=0.32.0",
]
```

- Use standard library `sqlite3` for `SessionDB` `FTS5` (no SQLAlchemy or external ORM wrappers).
- Omit agent harness CLIs, test frameworks from runtime `dependencies`, or unrequested network clients.

## 4. Operational Verification Checklist

- [ ] `SessionDB(db_path, read_only=False)` executes `PRAGMA journal_mode=WAL;` on startup.
- [ ] Read-only recall endpoints instantiate `SessionDB(db_path, read_only=True)` via `mode=ro`.
- [ ] Every user-supplied search string passes through `sanitize_fts5_query()` before `MATCH`.
- [ ] `hermes/pyproject.toml` declares only `fastapi`, `pydantic`, and `uvicorn` in runtime `dependencies`.

### `read_only=True` Write-Guard Verification

```python
def verify_readonly_guard(db_path: Path) -> None:
    ro_db = SessionDB(db_path, read_only=True)
    try:
        ro_db.append_turn(chat_id=1, role="user", content="test", created_at=0)
        raise AssertionError("Expected PermissionError on read_only=True SessionDB")
    except PermissionError:
        pass
```

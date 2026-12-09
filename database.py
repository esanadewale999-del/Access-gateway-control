import os
import sqlite3
import json
from pathlib import Path
from datetime import datetime

DB_PATH = Path(os.environ.get("DB_PATH", Path(__file__).parent / "biometric_access.db"))


def get_connection():
    """Return a SQLite connection with row_factory set to sqlite3.Row."""
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    """Initialize database tables and seed default access policies."""
    conn = get_connection()
    cur = conn.cursor()

    cur.execute("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            full_name TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'Staff',
            department TEXT NOT NULL DEFAULT 'General',
            registered_gender TEXT NOT NULL,
            registered_age INTEGER NOT NULL,
            face_descriptor TEXT NOT NULL,
            created_at TEXT NOT NULL
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS access_policies (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            zone_name TEXT NOT NULL UNIQUE,
            description TEXT DEFAULT '',
            min_age INTEGER NOT NULL DEFAULT 0,
            max_age INTEGER NOT NULL DEFAULT 120,
            allowed_gender TEXT NOT NULL DEFAULT 'Any',
            require_registered_match INTEGER NOT NULL DEFAULT 0,
            is_active INTEGER NOT NULL DEFAULT 1
        )
    """)

    cur.execute("""
        CREATE TABLE IF NOT EXISTS access_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            user_id INTEGER,
            user_name TEXT NOT NULL,
            zone_name TEXT NOT NULL,
            detected_age INTEGER NOT NULL,
            detected_gender TEXT NOT NULL,
            detected_emotion TEXT NOT NULL DEFAULT 'Neutral',
            confidence REAL NOT NULL,
            decision TEXT NOT NULL,
            reason TEXT NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
        )
    """)

    # Ensure detected_emotion column exists on older databases
    cols = [r[1] for r in cur.execute("PRAGMA table_info(access_logs)").fetchall()]
    if "detected_emotion" not in cols:
        cur.execute("ALTER TABLE access_logs ADD COLUMN detected_emotion TEXT NOT NULL DEFAULT 'Neutral'")

    # Seed default policies if table is empty
    cur.execute("SELECT COUNT(*) FROM access_policies")
    if cur.fetchone()[0] == 0:
        default_policies = [
            ("Main Lobby", "Open entry for all verified faces", 0, 120, "Any", 0, 1),
            ("Adult Restricted Zone (18+)", "Age-restricted facility (18 years and older)", 18, 120, "Any", 0, 1),
            ("Female-Only Lounge", "Restricted to female visitors aged 16+", 16, 120, "Female", 0, 1),
            ("Male-Only Locker Room", "Restricted to male visitors aged 16+", 16, 120, "Male", 0, 1),
            ("Executive Security Vault", "Registered biometric match required, age 21+", 21, 120, "Any", 1, 1),
        ]
        cur.executemany(
            """
            INSERT INTO access_policies
            (zone_name, description, min_age, max_age, allowed_gender, require_registered_match, is_active)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            default_policies,
        )

    conn.commit()
    conn.close()


def euclidean_distance(vec1, vec2):
    """Compute Euclidean distance between two equal-length numeric vectors."""
    if not vec1 or not vec2 or len(vec1) != len(vec2):
        return float("inf")
    return sum((a - b) ** 2 for a, b in zip(vec1, vec2)) ** 0.5


def find_matching_user(descriptor, threshold=0.55):
    """Find the closest enrolled user whose face descriptor is within threshold."""
    if not descriptor:
        return None, None

    conn = get_connection()
    users = conn.execute("SELECT * FROM users").fetchall()
    conn.close()

    best_user = None
    best_dist = float("inf")

    for user in users:
        try:
            stored_desc = json.loads(user["face_descriptor"])
            dist = euclidean_distance(descriptor, stored_desc)
            if dist < best_dist:
                best_dist = dist
                best_user = dict(user)
        except (json.JSONDecodeError, TypeError):
            continue

    if best_user and best_dist <= threshold:
        return best_user, round(best_dist, 4)
    return None, None

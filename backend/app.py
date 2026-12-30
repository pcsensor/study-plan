from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, status
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.getenv("DATA_DIR", str(BASE_DIR / "data")))
DB_PATH = Path(os.getenv("DB_PATH", str(DATA_DIR / "study.db")))
HTML_PATH = Path(os.getenv("HTML_PATH", str(BASE_DIR / "bsp-spring-recruitment-plan.html")))

DEFAULT_PLAN_ID = "bsp_spring_2027"
DEFAULT_USER_ID = "owner"
SESSION_COOKIE_NAME = "study_plan_session"

ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "").strip()
ALLOW_ANONYMOUS_WRITE = os.getenv("ALLOW_ANONYMOUS_WRITE", "false").lower() == "true"
SESSION_TTL_DAYS = max(1, int(os.getenv("SESSION_TTL_DAYS", "30")))
COOKIE_SECURE_MODE = os.getenv("COOKIE_SECURE", "auto").strip().lower()

ID_PATTERN = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")

# Simple in-memory rate limiting for failed logins: max 10 failures per 10 minutes per IP
LOGIN_WINDOW_SECONDS = 600
LOGIN_MAX_FAILURES = 10
_login_failures: dict[str, deque[float]] = defaultdict(deque)


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def load_or_create_session_secret() -> bytes:
    env_secret = os.getenv("SESSION_SECRET", "").strip()
    if env_secret:
        return env_secret.encode("utf-8")

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    secret_file = DATA_DIR / ".session_secret"
    if secret_file.exists():
        stored = secret_file.read_text(encoding="utf-8").strip()
        if stored:
            return stored.encode("utf-8")

    generated = secrets.token_urlsafe(48)
    secret_file.write_text(generated, encoding="utf-8")
    try:
        os.chmod(secret_file, 0o600)
    except OSError:
        pass
    return generated.encode("utf-8")


SESSION_SECRET: bytes = b""


def password_fingerprint() -> str:
    if not ADMIN_PASSWORD:
        return "none"
    return hashlib.sha256(ADMIN_PASSWORD.encode("utf-8")).hexdigest()[:16]


@contextmanager
def get_db():
    conn = sqlite3.connect(DB_PATH, timeout=10.0)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA busy_timeout=5000;")
        yield conn
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with get_db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS study_progress (
                plan_id      TEXT    NOT NULL,
                user_id      TEXT    NOT NULL DEFAULT 'owner',
                item_id      TEXT    NOT NULL,
                checked      INTEGER NOT NULL DEFAULT 0,
                completed_at TEXT,
                updated_at   TEXT    NOT NULL,
                PRIMARY KEY (plan_id, user_id, item_id)
            );
            """
        )
        conn.commit()


def validate_identifier(value: str, label: str) -> str:
    if not ID_PATTERN.match(value):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid {label}: {value}",
        )
    return value


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64url_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + padding)


def create_session_token() -> str:
    payload = {
        "sub": DEFAULT_USER_ID,
        "exp": int(time.time()) + SESSION_TTL_DAYS * 86400,
        "v": password_fingerprint(),
    }
    encoded_payload = b64url_encode(
        json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    )
    signature = hmac.new(SESSION_SECRET, encoded_payload.encode("ascii"), hashlib.sha256).digest()
    return f"{encoded_payload}.{b64url_encode(signature)}"


def verify_session_token(token: str | None) -> bool:
    if not token or "." not in token:
        return False
    try:
        encoded_payload, encoded_sig = token.split(".", 1)
        expected_sig = hmac.new(
            SESSION_SECRET, encoded_payload.encode("ascii"), hashlib.sha256
        ).digest()
        provided_sig = b64url_decode(encoded_sig)
        if not hmac.compare_digest(expected_sig, provided_sig):
            return False

        payload = json.loads(b64url_decode(encoded_payload).decode("utf-8"))
        if payload.get("sub") != DEFAULT_USER_ID:
            return False
        if int(payload.get("exp", 0)) < int(time.time()):
            return False
        if payload.get("v") != password_fingerprint():
            return False
        return True
    except Exception:
        return False


def is_request_authenticated(request: Request) -> bool:
    if ALLOW_ANONYMOUS_WRITE:
        return True
    if not ADMIN_PASSWORD:
        return False
    token = request.cookies.get(SESSION_COOKIE_NAME)
    return verify_session_token(token)


def require_write_auth(request: Request) -> None:
    if not is_request_authenticated(request):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="请先输入口令解锁编辑模式",
        )


def should_set_secure_cookie(request: Request) -> bool:
    if COOKIE_SECURE_MODE == "true":
        return True
    if COOKIE_SECURE_MODE == "false":
        return False
    forwarded_proto = request.headers.get("x-forwarded-proto", "")
    if forwarded_proto:
        first_proto = forwarded_proto.split(",")[0].strip().lower()
        return first_proto == "https"
    return request.url.scheme == "https"


def get_client_ip(request: Request) -> str:
    forwarded_for = request.headers.get("x-forwarded-for", "")
    if forwarded_for:
        return forwarded_for.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def check_login_rate_limit(ip: str) -> None:
    now = time.time()
    bucket = _login_failures[ip]
    while bucket and now - bucket[0] > LOGIN_WINDOW_SECONDS:
        bucket.popleft()
    if len(bucket) >= LOGIN_MAX_FAILURES:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="尝试次数过多，请 10 分钟后再试",
        )


def record_login_failure(ip: str) -> None:
    _login_failures[ip].append(time.time())


def clear_login_failures(ip: str) -> None:
    _login_failures.pop(ip, None)


@asynccontextmanager
async def lifespan(_: FastAPI):
    global SESSION_SECRET
    SESSION_SECRET = load_or_create_session_secret()
    init_db()
    yield


app = FastAPI(title="Study Plan Progress Server", lifespan=lifespan)


class LoginRequest(BaseModel):
    password: str = Field(..., min_length=1, max_length=256)


class ItemUpdateRequest(BaseModel):
    plan: str = Field(default=DEFAULT_PLAN_ID, min_length=1, max_length=64)
    checked: bool


class BulkUpdateRequest(BaseModel):
    plan: str = Field(default=DEFAULT_PLAN_ID, min_length=1, max_length=64)
    items: Dict[str, bool] = Field(default_factory=dict)


@app.get("/healthz")
def healthz():
    with get_db() as conn:
        conn.execute("SELECT 1").fetchone()
    return {"status": "ok"}


@app.get("/")
@app.get("/bsp-spring-recruitment-plan.html")
def serve_page():
    if not HTML_PATH.exists():
        raise HTTPException(status_code=404, detail="HTML file not found")
    return FileResponse(
        path=HTML_PATH,
        media_type="text/html; charset=utf-8",
        headers={"Cache-Control": "no-cache"},
    )


@app.get("/api/auth/me")
def auth_me(request: Request):
    return {
        "authenticated": is_request_authenticated(request),
        "authRequired": not ALLOW_ANONYMOUS_WRITE,
        "passwordConfigured": bool(ADMIN_PASSWORD) or ALLOW_ANONYMOUS_WRITE,
    }


@app.post("/api/auth/login")
def auth_login(payload: LoginRequest, request: Request, response: Response):
    if ALLOW_ANONYMOUS_WRITE:
        return {"authenticated": True}

    if not ADMIN_PASSWORD:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="服务端未配置 ADMIN_PASSWORD 环境变量，请先在 .env 中设置口令",
        )

    client_ip = get_client_ip(request)
    check_login_rate_limit(client_ip)

    if not hmac.compare_digest(payload.password, ADMIN_PASSWORD):
        record_login_failure(client_ip)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="口令错误，请重试",
        )

    clear_login_failures(client_ip)
    token = create_session_token()
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        max_age=SESSION_TTL_DAYS * 86400,
        httponly=True,
        samesite="lax",
        secure=should_set_secure_cookie(request),
        path="/",
    )
    return {"authenticated": True}


@app.post("/api/auth/logout")
def auth_logout(request: Request, response: Response):
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="lax",
        secure=should_set_secure_cookie(request),
    )
    return {"authenticated": False}


@app.get("/api/progress")
def get_progress(plan: str = Query(default=DEFAULT_PLAN_ID)):
    plan_id = validate_identifier(plan, "plan")
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT item_id, checked, updated_at
            FROM study_progress
            WHERE plan_id = ? AND user_id = ?
            """,
            (plan_id, DEFAULT_USER_ID),
        ).fetchall()

    items: dict[str, bool] = {}
    latest_updated: str | None = None
    for row in rows:
        items[row["item_id"]] = bool(row["checked"])
        updated_at = row["updated_at"]
        if updated_at and (latest_updated is None or updated_at > latest_updated):
            latest_updated = updated_at

    return {
        "plan": plan_id,
        "items": items,
        "updatedAt": latest_updated,
    }


@app.patch("/api/progress/{item_id}")
def update_progress_item(
    item_id: str,
    payload: ItemUpdateRequest,
    _: None = Depends(require_write_auth),
):
    plan_id = validate_identifier(payload.plan, "plan")
    clean_item_id = validate_identifier(item_id, "item_id")
    now = utc_now_iso()
    completed_at = now if payload.checked else None

    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO study_progress (plan_id, user_id, item_id, checked, completed_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(plan_id, user_id, item_id) DO UPDATE SET
                checked      = excluded.checked,
                completed_at = excluded.completed_at,
                updated_at   = excluded.updated_at
            """,
            (plan_id, DEFAULT_USER_ID, clean_item_id, int(payload.checked), completed_at, now),
        )
        conn.commit()

    return {
        "plan": plan_id,
        "itemId": clean_item_id,
        "checked": payload.checked,
        "updatedAt": now,
    }


@app.put("/api/progress/bulk")
def bulk_update_progress(
    payload: BulkUpdateRequest,
    _: None = Depends(require_write_auth),
):
    plan_id = validate_identifier(payload.plan, "plan")
    if len(payload.items) > 500:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="单次同步条目数过多",
        )

    now = utc_now_iso()
    records = []
    for raw_item_id, checked in payload.items.items():
        clean_item_id = validate_identifier(raw_item_id, "item_id")
        records.append(
            (
                plan_id,
                DEFAULT_USER_ID,
                clean_item_id,
                int(bool(checked)),
                now if checked else None,
                now,
            )
        )

    with get_db() as conn:
        conn.executemany(
            """
            INSERT INTO study_progress (plan_id, user_id, item_id, checked, completed_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(plan_id, user_id, item_id) DO UPDATE SET
                checked      = excluded.checked,
                completed_at = excluded.completed_at,
                updated_at   = excluded.updated_at
            """,
            records,
        )
        conn.commit()

    return {
        "plan": plan_id,
        "count": len(records),
        "updatedAt": now,
    }


@app.delete("/api/progress")
def reset_progress(
    plan: str = Query(default=DEFAULT_PLAN_ID),
    _: None = Depends(require_write_auth),
):
    plan_id = validate_identifier(plan, "plan")
    with get_db() as conn:
        cur = conn.execute(
            """
            DELETE FROM study_progress
            WHERE plan_id = ? AND user_id = ?
            """,
            (plan_id, DEFAULT_USER_ID),
        )
        conn.commit()
    return {
        "plan": plan_id,
        "deleted": cur.rowcount,
    }

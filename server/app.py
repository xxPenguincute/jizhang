#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""记账 · 多用户版后端

零第三方依赖：只用 Python 3 标准库 + SQLite。
用法：python3 app.py --host 127.0.0.1 --port 8787 --data-dir /var/lib/jizhang

设计要点
- 账号：用户名 + 密码（PBKDF2-HMAC-SHA256 加盐 20 万轮），登录发随机令牌（库里只存 sha256）。
- 账本：每个账号注册时自动有一本私有「我的账本」（is_default=1）。
- 共享：账本所有者生成邀请码（可编辑 / 只读，带有效期），别人登录后输入邀请码加入；
        所有者可在成员管理里改成员权限（editor / viewer）或移除成员。
- 数据：每本账存一份 JSON（结构与单机版 jz_data_v1 相同），带 rev 乐观锁：
        PUT 时 rev 必须等于当前 rev，否则 409 把最新 rev+data 返回给客户端合并后重试。
- 权限：owner / editor 可读写，viewer 只读；非成员一律 403。
- 安全：注册/登录/加入账本都有按 IP 的频率限制；请求体与账本数据有大小上限；
        静态文件走白名单；应用建议只监听 127.0.0.1，由 Caddy 反代并自动 HTTPS。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import traceback
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PBKDF2_ROUNDS = 200_000
MAX_BODY_BYTES = 2 * 1024 * 1024          # 单个请求体上限（含 base64 等）
MAX_DATA_BYTES = 1024 * 1024              # 单本账本数据上限（序列化后）
SESSION_TTL_MS = 90 * 24 * 3600 * 1000    # 登录有效期 90 天
USERNAME_RE = re.compile(r'^[A-Za-z0-9_\u4e00-\u9fa5]{2,20}$')
INVITE_CODE_RE = re.compile(r'^[A-Za-z0-9_-]{6,24}$')
BOOK_NAME_MAX = 20
ROLE_CN = {'owner': '所有者', 'editor': '可编辑', 'viewer': '只读'}


class ApiError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


def now_ms():
    return int(time.time() * 1000)


def hash_password(password, salt_hex=None):
    if salt_hex is None:
        salt_hex = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac('sha256', password.encode('utf-8'), bytes.fromhex(salt_hex), PBKDF2_ROUNDS).hex()
    return salt_hex, digest


def hash_token(token):
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


# --------------------------------------------------------------------------- #
# 存储层
# --------------------------------------------------------------------------- #
SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  username_lc TEXT NOT NULL UNIQUE,
  pw_salt TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS books(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  is_default INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 0,
  data TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS book_members(
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('owner','editor','viewer')),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, user_id)
);
CREATE TABLE IF NOT EXISTS invites(
  code TEXT PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('editor','viewer')),
  created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  uses INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_members_user ON book_members(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_invites_book ON invites(book_id);
"""


class Store:
    def __init__(self, data_dir):
        self.data_dir = os.path.abspath(data_dir)
        self.backup_dir = os.path.join(self.data_dir, 'backups')
        os.makedirs(self.backup_dir, exist_ok=True)
        self.db_path = os.path.join(self.data_dir, 'jizhang.db')
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        with self.lock:
            self.conn.execute('PRAGMA journal_mode=WAL')
            self.conn.execute('PRAGMA foreign_keys=ON')
            self.conn.executescript(SCHEMA)
            self.conn.commit()

    def close(self):
        with self.lock:
            try:
                self.conn.close()
            except Exception:
                pass

    # ---------- 账号 ----------
    def create_user(self, username, password):
        lc = username.lower()
        salt, digest = hash_password(password)
        ts = now_ms()
        with self.lock:
            try:
                cur = self.conn.execute(
                    'INSERT INTO users(username, username_lc, pw_salt, pw_hash, created_at) VALUES(?,?,?,?,?)',
                    (username, lc, salt, digest, ts))
            except sqlite3.IntegrityError:
                raise ApiError(409, '用户名已被注册，换一个吧')
            uid = cur.lastrowid
            # 注册即带一本私有「我的账本」
            cur = self.conn.execute(
                'INSERT INTO books(name, owner_id, is_default, rev, data, created_at, updated_at) VALUES(?,?,1,0,NULL,?,?)',
                ('我的账本', uid, ts, ts))
            bid = cur.lastrowid
            self.conn.execute(
                'INSERT INTO book_members(book_id, user_id, role, joined_at) VALUES(?,?,?,?)',
                (bid, uid, 'owner', ts))
            self.conn.commit()
            return {'id': uid, 'username': username}

    def verify_login(self, username, password):
        lc = username.strip().lower()
        with self.lock:
            row = self.conn.execute('SELECT * FROM users WHERE username_lc=?', (lc,)).fetchone()
        if row is None:
            # 用户不存在也跑一次哈希，避免通过响应时间猜用户名
            hash_password(password, '00' * 16)
            return None
        salt, expect = row['pw_salt'], row['pw_hash']
        _, digest = hash_password(password, salt)
        if not secrets.compare_digest(digest, expect):
            return None
        return {'id': row['id'], 'username': row['username']}

    def new_session(self, user_id):
        token = secrets.token_urlsafe(32)
        ts = now_ms()
        with self.lock:
            self.conn.execute('DELETE FROM sessions WHERE expires_at < ?', (ts,))
            self.conn.execute(
                'INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?,?,?,?)',
                (hash_token(token), user_id, ts, ts + SESSION_TTL_MS))
            self.conn.commit()
        return token

    def user_by_token(self, token):
        if not token or len(token) > 200:
            return None
        with self.lock:
            row = self.conn.execute(
                'SELECT u.id, u.username, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id '
                'WHERE s.token_hash=?', (hash_token(token),)).fetchone()
        if row is None or row['expires_at'] < now_ms():
            return None
        return {'id': row['id'], 'username': row['username']}

    def delete_session(self, token):
        with self.lock:
            self.conn.execute('DELETE FROM sessions WHERE token_hash=?', (hash_token(token),))
            self.conn.commit()

    # ---------- 账本 ----------
    _BOOK_SELECT = """
        SELECT b.id, b.name, b.owner_id, b.is_default, b.rev, b.updated_at, b.data,
               u.username AS owner_name, m.role AS role,
               (SELECT COUNT(*) FROM book_members m2 WHERE m2.book_id = b.id) AS member_count
        FROM books b
        JOIN book_members m ON m.book_id = b.id AND m.user_id = ?
        JOIN users u ON u.id = b.owner_id
    """

    @staticmethod
    def _book_meta(row):
        return {
            'id': row['id'], 'name': row['name'], 'role': row['role'],
            'ownerId': row['owner_id'], 'ownerName': row['owner_name'],
            'rev': row['rev'], 'updatedAt': row['updated_at'],
            'memberCount': row['member_count'], 'isDefault': bool(row['is_default']),
        }

    def list_books(self, user_id):
        with self.lock:
            rows = self.conn.execute(
                self._BOOK_SELECT + ' WHERE m.user_id = ? ORDER BY b.is_default DESC, b.id ASC',
                (user_id, user_id)).fetchall()
        return [self._book_meta(r) for r in rows]

    def _role(self, book_id, user_id):
        with self.lock:
            row = self.conn.execute(
                'SELECT role FROM book_members WHERE book_id=? AND user_id=?', (book_id, user_id)).fetchone()
        return row['role'] if row else None

    def _require_member(self, book_id, user_id):
        role = self._role(book_id, user_id)
        if role is None:
            raise ApiError(403, '无权访问这个账本')
        return role

    def _require_editor(self, book_id, user_id):
        role = self._require_member(book_id, user_id)
        if role not in ('owner', 'editor'):
            raise ApiError(403, '只有查看权限，不能修改')
        return role

    def get_book(self, user_id, book_id):
        with self.lock:
            row = self.conn.execute(
                self._BOOK_SELECT + ' WHERE b.id = ? AND m.user_id = ?', (user_id, book_id, user_id)).fetchone()
        if row is None:
            # 区分「不存在」和「不是成员」：统一 403，避免泄露账本是否存在
            exists = self._book_exists(book_id)
            raise ApiError(403, '无权访问这个账本' if exists else '账本不存在')
        data = None
        if row['data']:
            try:
                data = json.loads(row['data'])
            except Exception:
                data = None
        return self._book_meta(row), data

    def _book_exists(self, book_id):
        with self.lock:
            return self.conn.execute('SELECT 1 FROM books WHERE id=?', (book_id,)).fetchone() is not None

    @staticmethod
    def _clean_book_name(name):
        if not isinstance(name, str):
            raise ApiError(400, '账本名称不能为空')
        name = name.strip()
        if not name or len(name) > BOOK_NAME_MAX:
            raise ApiError(400, '账本名称需为 1–%d 个字' % BOOK_NAME_MAX)
        return name

    def create_book(self, user_id, name):
        name = self._clean_book_name(name)
        ts = now_ms()
        with self.lock:
            cur = self.conn.execute(
                'INSERT INTO books(name, owner_id, is_default, rev, data, created_at, updated_at) VALUES(?,?,0,0,NULL,?,?)',
                (name, user_id, ts, ts))
            bid = cur.lastrowid
            self.conn.execute(
                'INSERT INTO book_members(book_id, user_id, role, joined_at) VALUES(?,?,?,?)',
                (bid, user_id, 'owner', ts))
            self.conn.commit()
        meta, _ = self.get_book(user_id, bid)
        return meta

    def put_book_data(self, user_id, book_id, rev, data):
        self._require_editor(book_id, user_id)
        if not isinstance(rev, int) or isinstance(rev, bool) or rev < 0:
            raise ApiError(400, '缺少版本号')
        if not isinstance(data, dict):
            raise ApiError(400, '数据格式不对')
        if 'records' in data and not isinstance(data['records'], list):
            raise ApiError(400, '数据格式不对')
        raw = json.dumps(data, ensure_ascii=False, separators=(',', ':'))
        if len(raw.encode('utf-8')) > MAX_DATA_BYTES:
            raise ApiError(413, '账本数据太大了')
        ts = now_ms()
        with self.lock:
            cur = self.conn.execute(
                'UPDATE books SET data=?, rev=rev+1, updated_at=? WHERE id=? AND rev=?',
                (raw, ts, book_id, rev))
            if cur.rowcount == 0:
                row = self.conn.execute('SELECT rev, data, updated_at FROM books WHERE id=?', (book_id,)).fetchone()
                self.conn.commit()
                if row is None:
                    raise ApiError(404, '账本不存在')
                current = None
                if row['data']:
                    try:
                        current = json.loads(row['data'])
                    except Exception:
                        current = None
                raise ApiError(409, '版本冲突，需要先合并', conflict=True,
                               rev=row['rev'], data=current, updatedAt=row['updated_at'])
            row = self.conn.execute('SELECT rev, updated_at FROM books WHERE id=?', (book_id,)).fetchone()
            self.conn.commit()
        return {'rev': row['rev'], 'updatedAt': row['updated_at']}

    def rename_book(self, user_id, book_id, name):
        role = self._require_member(book_id, user_id)
        if role != 'owner':
            raise ApiError(403, '只有账本所有者能改名')
        name = self._clean_book_name(name)
        ts = now_ms()
        with self.lock:
            self.conn.execute('UPDATE books SET name=?, updated_at=? WHERE id=?', (name, ts, book_id))
            self.conn.commit()
        meta, _ = self.get_book(user_id, book_id)
        return meta

    def delete_book(self, user_id, book_id):
        role = self._require_member(book_id, user_id)
        if role != 'owner':
            raise ApiError(403, '只有账本所有者能删除账本')
        with self.lock:
            row = self.conn.execute('SELECT is_default FROM books WHERE id=?', (book_id,)).fetchone()
            if row is None:
                raise ApiError(404, '账本不存在')
            if row['is_default']:
                raise ApiError(400, '默认账本不能删除')
            self.conn.execute('DELETE FROM books WHERE id=?', (book_id,))
            self.conn.commit()

    def leave_book(self, user_id, book_id):
        role = self._require_member(book_id, user_id)
        if role == 'owner':
            raise ApiError(400, '账本所有者不能退出自己的账本，可以选择删除账本')
        with self.lock:
            self.conn.execute('DELETE FROM book_members WHERE book_id=? AND user_id=?', (book_id, user_id))
            self.conn.commit()

    # ---------- 成员 ----------
    def list_members(self, user_id, book_id):
        self._require_member(book_id, user_id)
        with self.lock:
            rows = self.conn.execute(
                'SELECT m.user_id, m.role, m.joined_at, u.username FROM book_members m '
                'JOIN users u ON u.id = m.user_id WHERE m.book_id=? '
                "ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 ELSE 2 END, m.joined_at ASC",
                (book_id,)).fetchall()
        return [{'userId': r['user_id'], 'username': r['username'], 'role': r['role'],
                 'joinedAt': r['joined_at']} for r in rows]

    def set_member_role(self, user_id, book_id, target_id, role):
        if self._require_member(book_id, user_id) != 'owner':
            raise ApiError(403, '只有账本所有者能修改成员权限')
        if role not in ('editor', 'viewer'):
            raise ApiError(400, '权限只能是「可编辑」或「只读」')
        target = self._role(book_id, target_id)
        if target is None:
            raise ApiError(404, '这个成员不在账本里')
        if target == 'owner':
            raise ApiError(400, '不能修改账本所有者的权限')
        with self.lock:
            self.conn.execute('UPDATE book_members SET role=? WHERE book_id=? AND user_id=?',
                              (role, book_id, target_id))
            self.conn.commit()

    def remove_member(self, user_id, book_id, target_id):
        if self._require_member(book_id, user_id) != 'owner':
            raise ApiError(403, '只有账本所有者能移除成员')
        target = self._role(book_id, target_id)
        if target is None:
            raise ApiError(404, '这个成员不在账本里')
        if target == 'owner':
            raise ApiError(400, '不能移除账本所有者')
        with self.lock:
            self.conn.execute('DELETE FROM book_members WHERE book_id=? AND user_id=?', (book_id, target_id))
            self.conn.commit()

    # ---------- 邀请码 ----------
    def create_invite(self, user_id, book_id, role, ttl_hours):
        self._require_editor(book_id, user_id)
        if role not in ('editor', 'viewer'):
            raise ApiError(400, '邀请权限只能是「可编辑」或「只读」')
        if not isinstance(ttl_hours, int) or isinstance(ttl_hours, bool) or ttl_hours < 1 or ttl_hours > 720:
            raise ApiError(400, '有效期需在 1 小时到 30 天之间')
        ts = now_ms()
        expires = ts + ttl_hours * 3600 * 1000
        with self.lock:
            # 顺便清掉过期很久的邀请码，避免表无限增长
            self.conn.execute('DELETE FROM invites WHERE expires_at < ?', (ts - 30 * 24 * 3600 * 1000,))
            for _ in range(10):
                code = secrets.token_urlsafe(6)   # 8 个字符
                try:
                    self.conn.execute(
                        'INSERT INTO invites(code, book_id, role, created_by, created_at, expires_at) VALUES(?,?,?,?,?,?)',
                        (code, book_id, role, user_id, ts, expires))
                    self.conn.commit()
                    return {'code': code, 'role': role, 'roleText': ROLE_CN[role], 'expiresAt': expires}
                except sqlite3.IntegrityError:
                    continue
        raise ApiError(500, '生成邀请码失败，请重试')

    def list_invites(self, user_id, book_id):
        self._require_editor(book_id, user_id)
        ts = now_ms()
        with self.lock:
            rows = self.conn.execute(
                'SELECT i.code, i.role, i.created_at, i.expires_at, i.uses, u.username AS creator FROM invites i '
                'JOIN users u ON u.id = i.created_by WHERE i.book_id=? AND i.revoked_at IS NULL AND i.expires_at > ? '
                'ORDER BY i.created_at DESC', (book_id, ts)).fetchall()
        return [{'code': r['code'], 'role': r['role'], 'roleText': ROLE_CN[r['role']],
                 'createdAt': r['created_at'], 'expiresAt': r['expires_at'], 'uses': r['uses'],
                 'creator': r['creator']} for r in rows]

    def _find_invite(self, code):
        if not isinstance(code, str) or not INVITE_CODE_RE.match(code):
            raise ApiError(404, '邀请码无效或已过期')
        with self.lock:
            row = self.conn.execute('SELECT * FROM invites WHERE code=?', (code,)).fetchone()
        if row is None or row['revoked_at'] is not None or row['expires_at'] < now_ms():
            raise ApiError(404, '邀请码无效或已过期')
        return row

    def revoke_invite(self, user_id, code):
        if not isinstance(code, str) or not INVITE_CODE_RE.match(code):
            raise ApiError(404, '邀请码不存在')
        with self.lock:
            row = self.conn.execute('SELECT * FROM invites WHERE code=?', (code,)).fetchone()
        if row is None:
            raise ApiError(404, '邀请码不存在')
        book_role = self._role(row['book_id'], user_id)
        if row['created_by'] != user_id and book_role != 'owner':
            raise ApiError(403, '只有创建者或账本所有者能撤销邀请码')
        with self.lock:
            self.conn.execute('UPDATE invites SET revoked_at=? WHERE code=? AND revoked_at IS NULL', (now_ms(), code))
            self.conn.commit()

    def accept_invite(self, user_id, code):
        row = self._find_invite(code)
        book_id = row['book_id']
        ts = now_ms()
        with self.lock:
            book = self.conn.execute('SELECT id, name FROM books WHERE id=?', (book_id,)).fetchone()
            if book is None:
                raise ApiError(404, '邀请码无效或已过期')
            existing = self.conn.execute(
                'SELECT role FROM book_members WHERE book_id=? AND user_id=?', (book_id, user_id)).fetchone()
            if existing is None:
                self.conn.execute(
                    'INSERT INTO book_members(book_id, user_id, role, joined_at) VALUES(?,?,?,?)',
                    (book_id, user_id, row['role'], ts))
                self.conn.execute('UPDATE invites SET uses=uses+1 WHERE code=?', (code,))
                self.conn.commit()
                joined = True
                role = row['role']
            else:
                joined = False
                role = existing['role']
        meta, _ = self.get_book(user_id, book_id)
        return {'book': meta, 'joined': joined, 'invitedRole': role}

    # ---------- 备份 ----------
    def backup(self, keep=14):
        ts = time.strftime('%Y%m%d-%H%M%S')
        dst = os.path.join(self.backup_dir, 'jizhang-%s.db' % ts)
        try:
            with self.lock:
                bck = sqlite3.connect(dst)
                try:
                    self.conn.backup(bck)
                finally:
                    bck.close()
        except Exception:
            traceback.print_exc()
            return None
        files = sorted(f for f in os.listdir(self.backup_dir) if f.startswith('jizhang-') and f.endswith('.db'))
        for old in files[:-keep]:
            try:
                os.remove(os.path.join(self.backup_dir, old))
            except OSError:
                pass
        return dst


# --------------------------------------------------------------------------- #
# 频率限制
# --------------------------------------------------------------------------- #
class RateLimiter:
    def __init__(self, enabled=True):
        self.enabled = enabled
        self.lock = threading.Lock()
        self.hits = {}

    def check(self, key, limit, window_sec):
        """返回 True 表示放行；False 表示超限。"""
        if not self.enabled:
            return True
        now = time.time()
        with self.lock:
            q = self.hits.get(key)
            if q is None:
                q = []
                self.hits[key] = q
            cutoff = now - window_sec
            while q and q[0] < cutoff:
                q.pop(0)
            if len(q) >= limit:
                return False
            q.append(now)
            if len(self.hits) > 5000:   # 简单的防膨胀清理
                for k in list(self.hits.keys()):
                    if not self.hits[k] or self.hits[k][-1] < cutoff:
                        self.hits.pop(k, None)
            return True


# --------------------------------------------------------------------------- #
# HTTP 处理
# --------------------------------------------------------------------------- #
STATIC_FILES = {
    '/': ('index.html', 'text/html; charset=utf-8', 'no-cache'),
    '/index.html': ('index.html', 'text/html; charset=utf-8', 'no-cache'),
    '/manifest.json': ('manifest.json', 'application/manifest+json; charset=utf-8', 'no-cache'),
    '/sw.js': ('sw.js', 'text/javascript; charset=utf-8', 'no-cache'),
    '/icon-180.png': ('icon-180.png', 'image/png', 'public, max-age=86400'),
    '/icon-192.png': ('icon-192.png', 'image/png', 'public, max-age=86400'),
    '/icon-512.png': ('icon-512.png', 'image/png', 'public, max-age=86400'),
    '/favicon.ico': ('icon-192.png', 'image/png', 'public, max-age=86400'),
}
HTML_CSP = ("default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
            "script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'")


class Handler(BaseHTTPRequestHandler):
    server_version = 'jizhang'
    sys_version = ''
    protocol_version = 'HTTP/1.1'

    # ---- 基础设施 ----
    @property
    def store(self) -> Store:
        return self.server.store

    @property
    def limiter(self) -> RateLimiter:
        return self.server.limiter

    def log_message(self, fmt, *args):
        if not self.server.quiet:
            sys.stderr.write('[%s] %s\n' % (time.strftime('%H:%M:%S'), fmt % args))

    def client_ip(self):
        if self.server.trust_proxy:
            xff = self.headers.get('X-Forwarded-For')
            if xff:
                return xff.split(',')[0].strip() or self.client_address[0]
        return self.client_address[0]

    def _send_bytes(self, status, body, ctype, cache='no-store', extra_headers=None):
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', cache)
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('X-Frame-Options', 'DENY')
        for k, v in (extra_headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def _send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        # 接口响应统一不复用连接：有些 4xx 是在没读完请求体时返回的，复用会把连接搞乱
        self.close_connection = True
        self._send_bytes(status, body, 'application/json; charset=utf-8', extra_headers={'Connection': 'close'})

    def _read_json(self):
        ctype = (self.headers.get('Content-Type') or '').split(';')[0].strip().lower()
        try:
            length = int(self.headers.get('Content-Length') or 0)
        except ValueError:
            raise ApiError(400, '请求格式不对')
        if length < 0:
            raise ApiError(400, '请求格式不对')
        if length > MAX_BODY_BYTES:
            # 先把请求体读掉再回 413，否则客户端还在写入时连接被关会报 Broken pipe
            remaining = min(length, 16 * 1024 * 1024)
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            raise ApiError(413, '内容太大了')
        raw = self.rfile.read(length) if length else b''
        if not raw:
            return {}
        if ctype and ctype != 'application/json':
            raise ApiError(415, '请求格式不对')
        try:
            obj = json.loads(raw.decode('utf-8'))
        except Exception:
            raise ApiError(400, '请求格式不对')
        if not isinstance(obj, dict):
            raise ApiError(400, '请求格式不对')
        return obj

    def _bearer(self):
        h = self.headers.get('Authorization') or ''
        if h.startswith('Bearer '):
            return h[7:].strip()
        return ''

    def _require_user(self):
        user = self.store.user_by_token(self._bearer())
        if user is None:
            raise ApiError(401, '请先登录')
        return user

    def _rl(self, name, limit, window_sec):
        if not self.limiter.check('%s:%s' % (name, self.client_ip()), limit, window_sec):
            raise ApiError(429, '操作太频繁了，请稍后再试')

    @staticmethod
    def _int_seg(s, what='编号'):
        if not s.isdigit() or len(s) > 12:
            raise ApiError(404, '接口不存在')
        return int(s)

    # ---- HTTP 方法 ----
    def do_GET(self):
        self._dispatch('GET')

    def do_POST(self):
        self._dispatch('POST')

    def do_PUT(self):
        self._dispatch('PUT')

    def do_PATCH(self):
        self._dispatch('PATCH')

    def do_DELETE(self):
        self._dispatch('DELETE')

    def _dispatch(self, method):
        try:
            path = urllib.parse.urlsplit(self.path).path
            if not path.startswith('/api/'):
                if method in ('GET', 'HEAD'):
                    self._serve_static(path)
                else:
                    self._send_json(404, {'ok': False, 'error': '接口不存在'})
                return
            parts = [urllib.parse.unquote(s) for s in path.split('/') if s][1:]
            self._route_api(method, parts)
        except ApiError as e:
            payload = {'ok': False, 'error': e.message}
            payload.update(e.extra)
            self._send_json(e.status, payload)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            traceback.print_exc()
            try:
                self._send_json(500, {'ok': False, 'error': '服务器出错了，请稍后再试'})
            except Exception:
                pass

    def _serve_static(self, path):
        info = STATIC_FILES.get(path)
        if info is None:
            self._send_json(404, {'ok': False, 'error': '页面不存在'})
            return
        fname, ctype, cache = info
        full = os.path.join(self.server.public_dir, fname)
        try:
            with open(full, 'rb') as f:
                body = f.read()
        except OSError:
            self._send_json(404, {'ok': False, 'error': '页面文件不存在'})
            return
        headers = {'Content-Security-Policy': HTML_CSP} if ctype.startswith('text/html') else None
        self._send_bytes(200, body, ctype, cache, headers)

    # ---- API 路由 ----
    def _route_api(self, method, p):
        if not p:
            raise ApiError(404, '接口不存在')
        head = p[0]
        if head == 'register' and method == 'POST' and len(p) == 1:
            return self._api_register()
        if head == 'login' and method == 'POST' and len(p) == 1:
            return self._api_login()
        if head == 'logout' and method == 'POST' and len(p) == 1:
            return self._api_logout()
        if head == 'me' and method == 'GET' and len(p) == 1:
            return self._api_me()
        if head == 'books':
            if len(p) == 1:
                if method == 'GET':
                    return self._api_books_list()
                if method == 'POST':
                    return self._api_book_create()
            if len(p) == 2:
                bid = self._int_seg(p[1], '账本')
                if method == 'GET':
                    return self._api_book_get(bid)
                if method == 'PUT':
                    return self._api_book_put(bid)
                if method == 'PATCH':
                    return self._api_book_rename(bid)
                if method == 'DELETE':
                    return self._api_book_delete(bid)
            if len(p) == 3:
                bid = self._int_seg(p[1], '账本')
                if p[2] == 'leave' and method == 'POST':
                    return self._api_book_leave(bid)
                if p[2] == 'members' and method == 'GET':
                    return self._api_members_list(bid)
                if p[2] == 'invites':
                    if method == 'GET':
                        return self._api_invites_list(bid)
                    if method == 'POST':
                        return self._api_invite_create(bid)
            if len(p) == 4 and p[2] == 'members':
                bid = self._int_seg(p[1], '账本')
                uid = self._int_seg(p[3], '用户')
                if method == 'PATCH':
                    return self._api_member_set_role(bid, uid)
                if method == 'DELETE':
                    return self._api_member_remove(bid, uid)
        if head == 'invites' and len(p) == 2 and method == 'DELETE':
            return self._api_invite_revoke(p[1])
        if head == 'invites' and len(p) == 3 and p[2] == 'accept' and method == 'POST':
            return self._api_invite_accept(p[1])
        raise ApiError(404, '接口不存在')

    # ---- 账号接口 ----
    def _api_register(self):
        self._rl('register', 30, 600)
        body = self._read_json()
        username = body.get('username')
        password = body.get('password')
        if not isinstance(username, str) or not USERNAME_RE.match(username.strip()):
            raise ApiError(400, '用户名需为 2–20 位字母、数字、下划线或汉字')
        username = username.strip()
        if not isinstance(password, str) or len(password) < 6 or len(password) > 64:
            raise ApiError(400, '密码长度需为 6–64 位')
        user = self.store.create_user(username, password)
        token = self.store.new_session(user['id'])
        self._send_json(200, {'ok': True, 'token': token, 'user': user})

    def _api_login(self):
        self._rl('login', 60, 600)
        body = self._read_json()
        username = body.get('username')
        password = body.get('password')
        if not isinstance(username, str) or not isinstance(password, str):
            raise ApiError(400, '请输入用户名和密码')
        user = self.store.verify_login(username.strip(), password)
        if user is None:
            raise ApiError(401, '用户名或密码不对')
        token = self.store.new_session(user['id'])
        self._send_json(200, {'ok': True, 'token': token, 'user': user})

    def _api_logout(self):
        token = self._bearer()
        if token:
            self.store.delete_session(token)
        self._send_json(200, {'ok': True})

    def _api_me(self):
        user = self._require_user()
        self._send_json(200, {'ok': True, 'user': user})

    # ---- 账本接口 ----
    def _api_books_list(self):
        user = self._require_user()
        self._send_json(200, {'ok': True, 'books': self.store.list_books(user['id'])})

    def _api_book_create(self):
        user = self._require_user()
        self._rl('book-create', 60, 600)
        body = self._read_json()
        meta = self.store.create_book(user['id'], body.get('name'))
        self._send_json(200, {'ok': True, 'book': meta})

    def _api_book_get(self, bid):
        user = self._require_user()
        meta, data = self.store.get_book(user['id'], bid)
        self._send_json(200, {'ok': True, 'book': meta, 'data': data})

    def _api_book_put(self, bid):
        user = self._require_user()
        body = self._read_json()
        res = self.store.put_book_data(user['id'], bid, body.get('rev'), body.get('data'))
        self._send_json(200, {'ok': True, 'rev': res['rev'], 'updatedAt': res['updatedAt']})

    def _api_book_rename(self, bid):
        user = self._require_user()
        body = self._read_json()
        meta = self.store.rename_book(user['id'], bid, body.get('name'))
        self._send_json(200, {'ok': True, 'book': meta})

    def _api_book_delete(self, bid):
        user = self._require_user()
        self.store.delete_book(user['id'], bid)
        self._send_json(200, {'ok': True})

    def _api_book_leave(self, bid):
        user = self._require_user()
        self.store.leave_book(user['id'], bid)
        self._send_json(200, {'ok': True})

    # ---- 成员接口 ----
    def _api_members_list(self, bid):
        user = self._require_user()
        self._send_json(200, {'ok': True, 'members': self.store.list_members(user['id'], bid)})

    def _api_member_set_role(self, bid, uid):
        user = self._require_user()
        body = self._read_json()
        self.store.set_member_role(user['id'], bid, uid, body.get('role'))
        self._send_json(200, {'ok': True, 'members': self.store.list_members(user['id'], bid)})

    def _api_member_remove(self, bid, uid):
        user = self._require_user()
        self.store.remove_member(user['id'], bid, uid)
        self._send_json(200, {'ok': True, 'members': self.store.list_members(user['id'], bid)})

    # ---- 邀请码接口 ----
    def _api_invite_create(self, bid):
        user = self._require_user()
        self._rl('invite-create', 60, 600)
        body = self._read_json()
        inv = self.store.create_invite(user['id'], bid, body.get('role'), body.get('ttlHours'))
        self._send_json(200, {'ok': True, 'invite': inv})

    def _api_invites_list(self, bid):
        user = self._require_user()
        self._send_json(200, {'ok': True, 'invites': self.store.list_invites(user['id'], bid)})

    def _api_invite_revoke(self, code):
        user = self._require_user()
        self.store.revoke_invite(user['id'], code)
        self._send_json(200, {'ok': True})

    def _api_invite_accept(self, code):
        user = self._require_user()
        self._rl('invite-accept', 40, 600)
        res = self.store.accept_invite(user['id'], code)
        self._send_json(200, {'ok': True, 'book': res['book'], 'joined': res['joined'],
                              'invitedRole': res['invitedRole']})


class AppServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr, handler, store, public_dir, limiter, quiet=False, trust_proxy=True):
        super().__init__(addr, handler)
        self.store = store
        self.public_dir = public_dir
        self.limiter = limiter
        self.quiet = quiet
        self.trust_proxy = trust_proxy


def backup_loop(store, interval_sec, stop_event):
    while not stop_event.wait(interval_sec):
        store.backup()


def build_server(host, port, data_dir, public_dir, rate_limit=True, quiet=False, trust_proxy=True):
    store = Store(data_dir)
    limiter = RateLimiter(enabled=rate_limit)
    return AppServer((host, port), Handler, store, os.path.abspath(public_dir), limiter,
                     quiet=quiet, trust_proxy=trust_proxy)


def main(argv=None):
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description='记账 · 多用户版后端')
    ap.add_argument('--host', default='127.0.0.1', help='监听地址（默认只监听本机，由 Caddy 反代）')
    ap.add_argument('--port', type=int, default=8787, help='监听端口（默认 8787）')
    ap.add_argument('--data-dir', default=os.path.join(here, 'data'), help='数据目录（SQLite 与备份）')
    ap.add_argument('--public', default=os.path.join(here, 'public'), help='前端静态文件目录')
    ap.add_argument('--no-rate-limit', action='store_true', help='关闭频率限制（仅测试用）')
    ap.add_argument('--quiet', action='store_true', help='不打印访问日志')
    ap.add_argument('--no-trust-proxy', action='store_true', help='不信任 X-Forwarded-For（直接暴露公网时用）')
    ap.add_argument('--backup-hours', type=float, default=6.0, help='自动备份间隔小时数（0 = 关闭定时备份）')
    args = ap.parse_args(argv)

    srv = build_server(args.host, args.port, args.data_dir, args.public,
                       rate_limit=not args.no_rate_limit, quiet=args.quiet,
                       trust_proxy=not args.no_trust_proxy)
    if not args.quiet:
        print('记账多用户版后端已启动: http://%s:%d  (数据目录 %s)' % (args.host, args.port, srv.store.data_dir))
    # 启动时先备份一次，再按间隔定时备份
    srv.store.backup()
    stop_event = threading.Event()
    if args.backup_hours > 0:
        t = threading.Thread(target=backup_loop, args=(srv.store, args.backup_hours * 3600, stop_event), daemon=True)
        t.start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_event.set()
        srv.server_close()
        srv.store.close()


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""多用户版后端的接口测试（只用 Python 标准库 unittest + urllib）。

运行：python3 server/tests/test_api.py
"""
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import app as backend  # noqa: E402


class Client:
    def __init__(self, base):
        self.base = base

    def call(self, method, path, body=None, token=None, headers=None):
        data = None
        h = {'Accept': 'application/json'}
        if body is not None:
            data = json.dumps(body).encode('utf-8')
            h['Content-Type'] = 'application/json'
        if token:
            h['Authorization'] = 'Bearer ' + token
        if headers:
            h.update(headers)
        req = urllib.request.Request(self.base + path, data=data, headers=h, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw = resp.read()
                ctype = resp.headers.get('Content-Type', '')
                return resp.status, (json.loads(raw) if 'json' in ctype else raw)
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                return e.code, json.loads(raw)
            except Exception:
                return e.code, raw


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix='jz-api-test-')
        cls.srv = backend.build_server('127.0.0.1', 0, cls.tmp, os.path.join(ROOT, 'public'),
                                       rate_limit=False, quiet=True)
        cls.port = cls.srv.server_address[1]
        cls.thread = threading.Thread(target=cls.srv.serve_forever, daemon=True)
        cls.thread.start()
        cls.c = Client('http://127.0.0.1:%d' % cls.port)

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.srv.store.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def register(self, username, password='secret123'):
        st, r = self.c.call('POST', '/api/register', {'username': username, 'password': password})
        self.assertEqual(st, 200, r)
        return r['token'], r['user']

    def login(self, username, password='secret123'):
        st, r = self.c.call('POST', '/api/login', {'username': username, 'password': password})
        self.assertEqual(st, 200, r)
        return r['token'], r['user']


class AuthTests(Base):
    def test_register_returns_token_and_default_book(self):
        tok, user = self.register('alice')
        self.assertEqual(user['username'], 'alice')
        st, r = self.c.call('GET', '/api/me', token=tok)
        self.assertEqual(st, 200)
        self.assertEqual(r['user']['username'], 'alice')
        st, r = self.c.call('GET', '/api/books', token=tok)
        self.assertEqual(st, 200)
        self.assertEqual(len(r['books']), 1)
        b = r['books'][0]
        self.assertEqual(b['name'], '我的账本')
        self.assertEqual(b['role'], 'owner')
        self.assertTrue(b['isDefault'])
        self.assertEqual(b['rev'], 0)
        self.assertEqual(b['memberCount'], 1)

    def test_register_validation(self):
        st, r = self.c.call('POST', '/api/register', {'username': 'a', 'password': 'secret123'})
        self.assertEqual(st, 400)
        self.assertIn('用户名', r['error'])
        st, r = self.c.call('POST', '/api/register', {'username': 'bad name', 'password': 'secret123'})
        self.assertEqual(st, 400)
        st, r = self.c.call('POST', '/api/register', {'username': 'bobx', 'password': '123'})
        self.assertEqual(st, 400)
        self.assertIn('密码', r['error'])
        st, r = self.c.call('POST', '/api/register', {'username': 'x' * 21, 'password': 'secret123'})
        self.assertEqual(st, 400)

    def test_duplicate_username_case_insensitive(self):
        self.register('Bob')
        st, r = self.c.call('POST', '/api/register', {'username': 'bob', 'password': 'secret123'})
        self.assertEqual(st, 409)
        self.assertIn('已被注册', r['error'])

    def test_chinese_username_ok(self):
        tok, user = self.register('小明')
        self.assertEqual(user['username'], '小明')
        tok2, _ = self.login('小明')
        self.assertTrue(tok2)

    def test_login_wrong_password(self):
        self.register('carol')
        st, r = self.c.call('POST', '/api/login', {'username': 'carol', 'password': 'wrongpass'})
        self.assertEqual(st, 401)
        self.assertEqual(r['error'], '用户名或密码不对')
        st, r = self.c.call('POST', '/api/login', {'username': 'nobody', 'password': 'secret123'})
        self.assertEqual(st, 401)

    def test_logout_invalidates_token(self):
        tok, _ = self.register('dave')
        self.assertEqual(self.c.call('GET', '/api/me', token=tok)[0], 200)
        self.assertEqual(self.c.call('POST', '/api/logout', token=tok)[0], 200)
        self.assertEqual(self.c.call('GET', '/api/me', token=tok)[0], 401)
        self.assertEqual(self.c.call('GET', '/api/books', token=tok)[0], 401)

    def test_two_sessions_both_valid_and_logout_one(self):
        tok1, _ = self.register('erin')
        tok2, _ = self.login('erin')
        self.c.call('POST', '/api/logout', token=tok1)
        self.assertEqual(self.c.call('GET', '/api/me', token=tok1)[0], 401)
        self.assertEqual(self.c.call('GET', '/api/me', token=tok2)[0], 200)

    def test_unauthorized_and_bad_token(self):
        self.assertEqual(self.c.call('GET', '/api/books')[0], 401)
        self.assertEqual(self.c.call('GET', '/api/books', token='not-a-real-token')[0], 401)
        self.assertEqual(self.c.call('GET', '/api/me', token='x' * 300)[0], 401)

    def test_password_not_stored_plaintext(self):
        self.register('frank', 'my-password-9')
        import sqlite3
        con = sqlite3.connect(os.path.join(self.tmp, 'jizhang.db'))
        row = con.execute("SELECT pw_salt, pw_hash FROM users WHERE username='frank'").fetchone()
        con.close()
        self.assertNotIn('my-password-9', row[1])
        self.assertEqual(len(row[1]), 64)
        self.assertEqual(len(row[0]), 32)


class BookTests(Base):
    def test_users_are_isolated(self):
        tok_a, _ = self.register('iso_a')
        tok_b, _ = self.register('iso_b')
        st, ra = self.c.call('GET', '/api/books', token=tok_a)
        bid_a = ra['books'][0]['id']
        # B 看不到 A 的账本，也读不到/写不了
        st, rb = self.c.call('GET', '/api/books', token=tok_b)
        self.assertEqual([b['name'] for b in rb['books']], ['我的账本'])
        self.assertNotEqual(rb['books'][0]['id'], bid_a)
        self.assertEqual(self.c.call('GET', '/api/books/%d' % bid_a, token=tok_b)[0], 403)
        self.assertEqual(self.c.call('PUT', '/api/books/%d' % bid_a, {'rev': 0, 'data': {'records': []}},
                                     token=tok_b)[0], 403)
        self.assertEqual(self.c.call('GET', '/api/books/%d/members' % bid_a, token=tok_b)[0], 403)
        self.assertEqual(self.c.call('GET', '/api/books/9999999', token=tok_b)[0], 403)

    def test_data_roundtrip_and_rev(self):
        tok, _ = self.register('rev_user')
        bid = self.c.call('GET', '/api/books', token=tok)[1]['books'][0]['id']
        st, r = self.c.call('GET', '/api/books/%d' % bid, token=tok)
        self.assertEqual(st, 200)
        self.assertIsNone(r['data'])
        self.assertEqual(r['book']['rev'], 0)
        data = {'version': 1, 'settings': {'startDay': 1, 'updatedAt': 1}, 'records': [
            {'id': 'r1', 'type': 'expense', 'amount': 12.5, 'category': '餐饮', 'date': '2026-12-25'}]}
        st, r = self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': data}, token=tok)
        self.assertEqual(st, 200)
        self.assertEqual(r['rev'], 1)
        st, r = self.c.call('GET', '/api/books/%d' % bid, token=tok)
        self.assertEqual(r['book']['rev'], 1)
        self.assertEqual(r['data'], data)
        # 用旧 rev 再写 → 409 并带回最新数据
        data2 = dict(data, records=[])
        st, r = self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': data2}, token=tok)
        self.assertEqual(st, 409)
        self.assertTrue(r.get('conflict'))
        self.assertEqual(r['rev'], 1)
        self.assertEqual(r['data'], data)
        # 用正确 rev 再写
        st, r = self.c.call('PUT', '/api/books/%d' % bid, {'rev': 1, 'data': data2}, token=tok)
        self.assertEqual(st, 200)
        self.assertEqual(r['rev'], 2)

    def test_put_validation(self):
        tok, _ = self.register('val_user')
        bid = self.c.call('GET', '/api/books', token=tok)[1]['books'][0]['id']
        self.assertEqual(self.c.call('PUT', '/api/books/%d' % bid, {'data': {'records': []}}, token=tok)[0], 400)
        self.assertEqual(self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': []}, token=tok)[0], 400)
        self.assertEqual(self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': {'records': 'x'}}, token=tok)[0], 400)
        big = {'records': [], 'blob': 'x' * (backend.MAX_DATA_BYTES + 100)}
        self.assertEqual(self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': big}, token=tok)[0], 413)
        # 超长请求体
        st, _ = self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': {'blob': 'x' * (backend.MAX_BODY_BYTES + 10)}},
                            token=tok)
        self.assertEqual(st, 413)

    def test_create_rename_delete_book(self):
        tok, _ = self.register('book_user')
        st, r = self.c.call('POST', '/api/books', {'name': '  旅行账本  '}, token=tok)
        self.assertEqual(st, 200)
        self.assertEqual(r['book']['name'], '旅行账本')
        self.assertFalse(r['book']['isDefault'])
        bid = r['book']['id']
        lst = self.c.call('GET', '/api/books', token=tok)[1]['books']
        self.assertEqual([b['name'] for b in lst], ['我的账本', '旅行账本'])
        # 重名/空名校验
        self.assertEqual(self.c.call('POST', '/api/books', {'name': '   '}, token=tok)[0], 400)
        self.assertEqual(self.c.call('POST', '/api/books', {'name': 'x' * 21}, token=tok)[0], 400)
        # 改名
        st, r = self.c.call('PATCH', '/api/books/%d' % bid, {'name': '日本旅行'}, token=tok)
        self.assertEqual(st, 200)
        self.assertEqual(r['book']['name'], '日本旅行')
        # 改默认账本名字可以，删默认账本不行
        def_id = [b for b in lst if b['isDefault']][0]['id']
        self.assertEqual(self.c.call('PATCH', '/api/books/%d' % def_id, {'name': '我的日常'}, token=tok)[0], 200)
        st, r = self.c.call('DELETE', '/api/books/%d' % def_id, token=tok)
        self.assertEqual(st, 400)
        self.assertIn('默认账本', r['error'])
        # 删普通账本
        self.assertEqual(self.c.call('DELETE', '/api/books/%d' % bid, token=tok)[0], 200)
        self.assertEqual(self.c.call('GET', '/api/books/%d' % bid, token=tok)[0], 403)
        self.assertEqual([b['name'] for b in self.c.call('GET', '/api/books', token=tok)[1]['books']], ['我的日常'])

    def test_unknown_routes(self):
        self.assertEqual(self.c.call('GET', '/api/nope')[0], 404)
        self.assertEqual(self.c.call('POST', '/api/books', {'name': 'x'})[0], 401)
        tok, _ = self.register('route_user')
        self.assertEqual(self.c.call('GET', '/api/books/abc', token=tok)[0], 404)
        self.assertEqual(self.c.call('GET', '/api/books/1/nope', token=tok)[0], 404)


class SharingTests(Base):
    def _book_of(self, tok):
        return self.c.call('GET', '/api/books', token=tok)[1]['books'][0]['id']

    def _invite(self, tok, bid, role, ttl=24):
        st, r = self.c.call('POST', '/api/books/%d/invites' % bid, {'role': role, 'ttlHours': ttl}, token=tok)
        self.assertEqual(st, 200, r)
        return r['invite']

    def test_viewer_invite_and_read_only(self):
        tok_a, _ = self.register('sh_owner1')
        tok_b, _ = self.register('sh_viewer1')
        bid = self._book_of(tok_a)
        self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': {'records': [{'id': 'x1'}]}}, token=tok_a)
        inv = self._invite(tok_a, bid, 'viewer')
        self.assertEqual(inv['role'], 'viewer')
        self.assertEqual(inv['roleText'], '只读')
        st, r = self.c.call('POST', '/api/invites/%s/accept' % inv['code'], token=tok_b)
        self.assertEqual(st, 200)
        self.assertTrue(r['joined'])
        self.assertEqual(r['book']['role'], 'viewer')
        self.assertEqual(r['book']['id'], bid)
        # B 的账本列表：自己的默认账本（owner）+ 被邀请的这本（viewer）
        books_b = self.c.call('GET', '/api/books', token=tok_b)[1]['books']
        by_id = {b['id']: b for b in books_b}
        self.assertEqual(len(books_b), 2)
        self.assertEqual(by_id[bid]['role'], 'viewer')
        self.assertEqual(by_id[bid]['ownerName'], 'sh_owner1')
        others = [b for b in books_b if b['id'] != bid]
        self.assertEqual(len(others), 1)
        self.assertEqual(others[0]['role'], 'owner')
        self.assertTrue(others[0]['isDefault'])
        # 可以读，不能写，不能邀请，不能改名
        st, r = self.c.call('GET', '/api/books/%d' % bid, token=tok_b)
        self.assertEqual(st, 200)
        self.assertEqual(r['data']['records'][0]['id'], 'x1')
        st, r = self.c.call('PUT', '/api/books/%d' % bid, {'rev': 1, 'data': {'records': []}}, token=tok_b)
        self.assertEqual(st, 403)
        self.assertIn('只有查看权限', r['error'])
        st, r = self.c.call('POST', '/api/books/%d/invites' % bid, {'role': 'viewer', 'ttlHours': 24}, token=tok_b)
        self.assertEqual(st, 403)
        self.assertEqual(self.c.call('PATCH', '/api/books/%d' % bid, {'name': 'hack'}, token=tok_b)[0], 403)
        # 成员列表两边一致
        mem_a = self.c.call('GET', '/api/books/%d/members' % bid, token=tok_a)[1]['members']
        self.assertEqual([(m['username'], m['role']) for m in mem_a], [('sh_owner1', 'owner'), ('sh_viewer1', 'viewer')])
        mem_b = self.c.call('GET', '/api/books/%d/members' % bid, token=tok_b)[1]['members']
        self.assertEqual(len(mem_b), 2)
        # 重复接受同一个邀请码不重复加入
        st, r = self.c.call('POST', '/api/invites/%s/accept' % inv['code'], token=tok_b)
        self.assertEqual(st, 200)
        self.assertFalse(r['joined'])

    def test_editor_invite_can_write_and_invite(self):
        tok_a, _ = self.register('sh_owner2')
        tok_b, _ = self.register('sh_editor2')
        tok_c, _ = self.register('sh_viewer2')
        bid = self._book_of(tok_a)
        inv = self._invite(tok_a, bid, 'editor', 168)
        st, r = self.c.call('POST', '/api/invites/%s/accept' % inv['code'], token=tok_b)
        self.assertEqual(st, 200)
        self.assertEqual(r['book']['role'], 'editor')
        # B 可以写
        st, r = self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': {'records': [{'id': 'e1'}]}}, token=tok_b)
        self.assertEqual(st, 200, r)
        self.assertEqual(r['rev'], 1)
        # B 能查看/生成邀请；生成的只读邀请让 C 以 viewer 加入
        lst = self.c.call('GET', '/api/books/%d/invites' % bid, token=tok_b)[1]['invites']
        self.assertEqual(len(lst), 1)
        inv2 = self._invite(tok_b, bid, 'viewer')
        st, r = self.c.call('POST', '/api/invites/%s/accept' % inv2['code'], token=tok_c)
        self.assertEqual(r['book']['role'], 'viewer')
        # B（editor）不能改成员权限 / 移人 / 删账本
        cid = self.c.call('GET', '/api/me', token=tok_c)[1]['user']['id']
        self.assertEqual(self.c.call('PATCH', '/api/books/%d/members/%d' % (bid, cid), {'role': 'editor'}, token=tok_b)[0], 403)
        self.assertEqual(self.c.call('DELETE', '/api/books/%d/members/%d' % (bid, cid), token=tok_b)[0], 403)
        self.assertEqual(self.c.call('DELETE', '/api/books/%d' % bid, token=tok_b)[0], 403)

    def test_owner_switch_member_role_and_remove(self):
        tok_a, _ = self.register('sh_owner3')
        tok_b, _ = self.register('sh_member3')
        bid = self._book_of(tok_a)
        inv = self._invite(tok_a, bid, 'editor')
        self.c.call('POST', '/api/invites/%s/accept' % inv['code'], token=tok_b)
        bid_b = self.c.call('GET', '/api/me', token=tok_b)[1]['user']['id']
        # 改成只读 → 立刻写不了
        st, r = self.c.call('PATCH', '/api/books/%d/members/%d' % (bid, bid_b), {'role': 'viewer'}, token=tok_a)
        self.assertEqual(st, 200)
        self.assertIn(('sh_member3', 'viewer'), [(m['username'], m['role']) for m in r['members']])
        self.assertEqual(self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': {'records': []}}, token=tok_b)[0], 403)
        # 改回可编辑 → 又能写
        self.assertEqual(self.c.call('PATCH', '/api/books/%d/members/%d' % (bid, bid_b), {'role': 'editor'}, token=tok_a)[0], 200)
        self.assertEqual(self.c.call('PUT', '/api/books/%d' % bid, {'rev': 0, 'data': {'records': []}}, token=tok_b)[0], 200)
        # 非法权限 / 改所有者 / 改不存在成员
        self.assertEqual(self.c.call('PATCH', '/api/books/%d/members/%d' % (bid, bid_b), {'role': 'owner'}, token=tok_a)[0], 400)
        aid = self.c.call('GET', '/api/me', token=tok_a)[1]['user']['id']
        st, r = self.c.call('PATCH', '/api/books/%d/members/%d' % (bid, aid), {'role': 'viewer'}, token=tok_a)
        self.assertEqual(st, 400)
        self.assertIn('所有者', r['error'])
        self.assertEqual(self.c.call('PATCH', '/api/books/%d/members/999999' % bid, {'role': 'viewer'}, token=tok_a)[0], 404)
        # 移除成员 → B 立即失去访问
        st, r = self.c.call('DELETE', '/api/books/%d/members/%d' % (bid, bid_b), token=tok_a)
        self.assertEqual(st, 200)
        self.assertEqual(len(r['members']), 1)
        self.assertEqual(self.c.call('GET', '/api/books/%d' % bid, token=tok_b)[0], 403)
        self.assertEqual(self.c.call('DELETE', '/api/books/%d/members/%d' % (bid, aid), token=tok_a)[0], 400)

    def test_member_leave_and_owner_cannot_leave(self):
        tok_a, _ = self.register('sh_owner4')
        tok_b, _ = self.register('sh_member4')
        bid = self._book_of(tok_a)
        inv = self._invite(tok_a, bid, 'editor')
        self.c.call('POST', '/api/invites/%s/accept' % inv['code'], token=tok_b)
        self.assertEqual(self.c.call('POST', '/api/books/%d/leave' % bid, token=tok_b)[0], 200)
        self.assertEqual(self.c.call('GET', '/api/books/%d' % bid, token=tok_b)[0], 403)
        self.assertEqual(len(self.c.call('GET', '/api/books', token=tok_b)[1]['books']), 1)
        st, r = self.c.call('POST', '/api/books/%d/leave' % bid, token=tok_a)
        self.assertEqual(st, 400)
        self.assertIn('所有者', r['error'])

    def test_invite_revoke_expire_and_validation(self):
        tok_a, _ = self.register('sh_owner5')
        tok_b, _ = self.register('sh_member5')
        bid = self._book_of(tok_a)
        # 非法参数
        self.assertEqual(self.c.call('POST', '/api/books/%d/invites' % bid, {'role': 'owner', 'ttlHours': 24}, token=tok_a)[0], 400)
        self.assertEqual(self.c.call('POST', '/api/books/%d/invites' % bid, {'role': 'editor', 'ttlHours': 0}, token=tok_a)[0], 400)
        self.assertEqual(self.c.call('POST', '/api/books/%d/invites' % bid, {'role': 'editor', 'ttlHours': 721}, token=tok_a)[0], 400)
        inv = self._invite(tok_a, bid, 'viewer')
        inv_b = self._invite(tok_a, bid, 'editor')
        # B 不能撤销别人的邀请码
        self.assertEqual(self.c.call('DELETE', '/api/invites/%s' % inv_b['code'], token=tok_b)[0], 403)
        # 撤销后失效
        self.assertEqual(self.c.call('DELETE', '/api/invites/%s' % inv['code'], token=tok_a)[0], 200)
        st, r = self.c.call('POST', '/api/invites/%s/accept' % inv['code'], token=tok_b)
        self.assertEqual(st, 404)
        self.assertIn('无效或已过期', r['error'])
        lst = self.c.call('GET', '/api/books/%d/invites' % bid, token=tok_a)[1]['invites']
        self.assertEqual([i['code'] for i in lst], [inv_b['code']])
        # 有效期：直接把库里到期时间改成过去 → 失效且不出现在活跃列表
        import sqlite3
        con = sqlite3.connect(os.path.join(self.tmp, 'jizhang.db'))
        con.execute('UPDATE invites SET expires_at=? WHERE code=?', (1, inv_b['code']))
        con.commit()
        con.close()
        st, r = self.c.call('POST', '/api/invites/%s/accept' % inv_b['code'], token=tok_b)
        self.assertEqual(st, 404)
        self.assertEqual(self.c.call('GET', '/api/books/%d/invites' % bid, token=tok_a)[1]['invites'], [])
        # 乱七八糟的邀请码
        self.assertEqual(self.c.call('POST', '/api/invites/!!!!/accept', token=tok_b)[0], 404)
        self.assertEqual(self.c.call('POST', '/api/invites/notexist123/accept', token=tok_b)[0], 404)

    def test_book_delete_removes_members_and_invites(self):
        tok_a, _ = self.register('sh_owner6')
        tok_b, _ = self.register('sh_member6')
        st, r = self.c.call('POST', '/api/books', {'name': '临时账本'}, token=tok_a)
        bid = r['book']['id']
        inv = self._invite(tok_a, bid, 'editor')
        self.c.call('POST', '/api/invites/%s/accept' % inv['code'], token=tok_b)
        self.assertEqual(self.c.call('DELETE', '/api/books/%d' % bid, token=tok_a)[0], 200)
        self.assertEqual(self.c.call('GET', '/api/books/%d' % bid, token=tok_b)[0], 403)
        self.assertEqual(self.c.call('POST', '/api/invites/%s/accept' % inv['code'], token=tok_b)[0], 404)


class StaticAndRateLimitTests(unittest.TestCase):
    def test_static_whitelist_and_headers(self):
        tmp = tempfile.mkdtemp(prefix='jz-api-static-')
        pub = os.path.join(ROOT, 'public')
        srv = backend.build_server('127.0.0.1', 0, tmp, pub, rate_limit=False, quiet=True)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        c = Client('http://127.0.0.1:%d' % port)
        try:
            for path in ('/', '/index.html', '/manifest.json', '/sw.js', '/icon-192.png'):
                st, body = c.call('GET', path)
                self.assertEqual(st, 200, path)
            st, body = c.call('GET', '/../app.py')
            self.assertEqual(st, 404)
            st, body = c.call('GET', '/app.py')
            self.assertEqual(st, 404)
            st, body = c.call('GET', '/api/nope')
            self.assertEqual(st, 404)
        finally:
            srv.shutdown()
            srv.server_close()
            srv.store.close()
            shutil.rmtree(tmp, ignore_errors=True)

    def test_rate_limit_register_and_login(self):
        tmp = tempfile.mkdtemp(prefix='jz-api-rl-')
        srv = backend.build_server('127.0.0.1', 0, tmp, os.path.join(ROOT, 'public'),
                                   rate_limit=True, quiet=True)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        c = Client('http://127.0.0.1:%d' % port)
        try:
            last = None
            for i in range(31):
                st, r = c.call('POST', '/api/register', {'username': 'rl_%d' % i, 'password': 'secret123'})
                last = (st, r)
                if st == 429:
                    break
            self.assertEqual(last[0], 429, last)
            self.assertIn('频繁', last[1]['error'])
            # 登录限制 60 次/10 分钟
            got429 = False
            for i in range(61):
                st, r = c.call('POST', '/api/login', {'username': 'rl_0', 'password': 'wrong-pass'})
                if st == 429:
                    got429 = True
                    break
            self.assertTrue(got429)
        finally:
            srv.shutdown()
            srv.server_close()
            srv.store.close()
            shutil.rmtree(tmp, ignore_errors=True)

    def test_backup_creates_file(self):
        tmp = tempfile.mkdtemp(prefix='jz-api-bak-')
        try:
            store = backend.Store(tmp)
            store.create_user('bak_user', 'secret123')
            dst = store.backup()
            self.assertTrue(dst and os.path.exists(dst))
            self.assertGreater(os.path.getsize(dst), 0)
            # 只保留最近 keep 份
            for _ in range(3):
                store.backup(keep=2)
            files = [f for f in os.listdir(os.path.join(tmp, 'backups')) if f.endswith('.db')]
            self.assertLessEqual(len(files), 2)
            store.close()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    unittest.main(verbosity=2)

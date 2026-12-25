"""Offline iLink wire tests. No real account, network, or local tokens."""
import base64
import importlib.util
import json
from pathlib import Path
import socket
import ssl
import unittest
from unittest.mock import patch


script = Path(__file__).resolve().parents[1] / "mosslab/wechat_ilink.py"
spec = importlib.util.spec_from_file_location("wechat_ilink", script)
ilink = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ilink)

# Synthetic values in the shapes documented by Tencent/openclaw-weixin.
HOST = "ilinkai.weixin.qq.com"
BASE = "https://" + HOST
QR = "0123456789abcdef0123456789abcdef"
URL = "https://liteapp.weixin.qq.com/q/7GiQu1?qrcode=" + QR + "&bot_type=3"
BOT = "111111111111@im.bot"
OWNER = "wxid_sample@im.wechat"
TOKEN = BOT + ":test-secret"
CONTEXT = "Zml4dHVyZS1jb250ZXh0"
PAIRED = {"status": "confirmed", "bot_token": TOKEN, "ilink_bot_id": BOT,
          "ilink_user_id": OWNER, "baseurl": BASE + "/"}
ACCOUNT = {"token": TOKEN, "user_id": OWNER, "bot_id": BOT, "base_url": BASE}
ITEM = {"type": 1, "is_completed": True, "text_item": {"text": "允许 315029"}}
MESSAGE = {"message_id": 17294567891234567890, "from_user_id": OWNER,
           "to_user_id": BOT, "session_id": OWNER + "#" + BOT,
           "create_time_ms": 1774158905123, "message_type": 1, "message_state": 2,
           "item_list": [ITEM], "context_token": CONTEXT}


class IlinkTests(unittest.TestCase):
    def setUp(self):
        transport = patch("http.client.HTTPSConnection")
        self.connect = transport.start()
        self.addCleanup(transport.stop)
        self.conn = self.connect.return_value
        self.response = self.conn.getresponse.return_value

    def reply(self, data, status=200):
        self.response.status = status
        self.response.read.return_value = data if isinstance(data, bytes) else json.dumps(data).encode()

    def request(self, path, authenticated=True, method="POST"):
        args, kwargs = self.connect.call_args
        self.assertEqual(args, (HOST,))
        tls = kwargs["context"]
        self.assertTrue(tls.check_hostname)
        self.assertEqual(tls.verify_mode, ssl.CERT_REQUIRED)
        self.assertGreaterEqual(tls.minimum_version, ssl.TLSVersion.TLSv1_2)
        self.assertTrue(0 < kwargs["timeout"] <= 40)
        args, kwargs = self.conn.request.call_args
        self.assertEqual(args, (method, "/ilink/bot/" + path))
        headers = kwargs["headers"]
        self.assertEqual(headers["iLink-App-Id"], "bot")
        self.assertEqual(headers["iLink-App-ClientVersion"], str(3 << 16))
        if not authenticated:
            self.assertNotIn("Authorization", headers)
        if method == "GET":
            self.assertNotIn("AuthorizationType", headers)
            self.assertNotIn("X-WECHAT-UIN", headers)
            self.assertIsNone(kwargs["body"])
            return
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(headers["AuthorizationType"], "ilink_bot_token")
        self.assertTrue(0 <= int(base64.b64decode(headers["X-WECHAT-UIN"])) < 2**32)
        body = json.loads(kwargs["body"])
        if authenticated:
            self.assertEqual(headers["Authorization"], "Bearer " + TOKEN)
            info = body.pop("base_info")
            self.assertEqual(info["channel_version"], "3.0.0")
            self.assertTrue(info["bot_agent"].startswith("MossLab/"))
        return body

    def test_bind_owner_then_confirm(self):
        self.reply({"ret": 0, "qrcode": QR, "qrcode_img_content": URL})
        self.assertEqual(ilink.begin(), {"qrcode": QR, "url": URL})
        self.assertEqual(self.request("get_bot_qrcode?bot_type=3", False), {"local_token_list": []})
        self.reply(PAIRED)
        self.assertEqual(ilink.poll(QR), {"status": "confirmed", "account": ACCOUNT})
        self.request("get_qrcode_status?qrcode=" + QR, False, "GET")

    def test_temporary_status_pin_and_safe_redirect(self):
        for status in ("wait", "scaned", "expired", "verify_code_blocked", "binded_redirect"):
            self.reply(dict(PAIRED, status=status))
            self.assertEqual(ilink.poll(QR), {"status": status})
        self.reply({"status": "confirmed_but_need_verifycode"})
        self.assertEqual(ilink.poll(QR), {"status": "need_verifycode"})
        self.reply({"status": "scaned_but_redirect", "redirect_host": "ilinkai2.weixin.qq.com"})
        redirect = ilink.poll("a&b+/=", "001308")
        self.request("get_qrcode_status?qrcode=a%26b%2B%2F%3D&verify_code=001308", False, "GET")
        self.assertEqual(redirect, {"status": "scaned_but_redirect", "base_url": "https://ilinkai2.weixin.qq.com"})
        self.reply({"status": "scaned"})
        ilink.poll(QR, base_url=redirect["base_url"])
        self.assertEqual(self.connect.call_args.args, ("ilinkai2.weixin.qq.com",))
        ilink.poll(QR)
        self.request("get_qrcode_status?qrcode=" + QR, False, "GET")

    def test_refuse_bad_pin_credential_and_host_before_network(self):
        for code in ("１２", "12&extra=1", "1" * 13, "10\n", 123):
            self.assertRaises(ilink.IlinkError, ilink.poll, QR, code)
        for url in ("http://" + HOST, BASE + ".evil.example", BASE + "@evil.example",
                    BASE + ":444", BASE + "/path", "https://weixin.qq.com", BASE + "?secret=1",
                    BASE + "\r\n", "https://127.0.0.1", None):
            self.assertRaises(ilink.IlinkError, ilink.poll, QR, "", url)
            self.assertRaises(ilink.IlinkError, ilink.receive, dict(ACCOUNT, base_url=url), "")
            self.assertRaises(ilink.IlinkError, ilink.send, dict(ACCOUNT, base_url=url), CONTEXT, "hi")
        self.assertRaises(ilink.IlinkError, ilink.receive, dict(ACCOUNT, token="x\r\nY:z"), "")
        self.connect.assert_not_called()

    def test_no_open_redirect_or_incomplete_login(self):
        for url in ("javascript:alert(1)", URL.replace("https:", "http:"),
                    URL.replace("qq.com", "qq.com@evil.example"), URL + "\n"):
            self.reply({"qrcode": QR, "qrcode_img_content": url})
            self.assertRaises(ilink.IlinkError, ilink.begin)
        for data in (dict(PAIRED, baseurl="https://evil.example"), dict(PAIRED, ilink_user_id=""),
                     dict(PAIRED, bot_token=""), dict(PAIRED, ilink_bot_id=OWNER),
                     {"status": "scaned_but_redirect", "redirect_host": HOST + ".evil.example"},
                     {"status": "unknown", "bot_token": TOKEN}):
            self.reply(data)
            self.assertRaises(ilink.IlinkError, ilink.poll, QR)

    def test_get_updates_keeps_exact_64_bit_ids_and_cursor(self):
        self.reply({"ret": 0, "get_updates_buf": "QUJD", "longpolling_timeout_ms": 35000,
                    "msgs": [MESSAGE, dict(MESSAGE, message_id="18446744073709551615")]})
        cursor, batch = ilink.receive(ACCOUNT, "")
        self.assertEqual(self.request("getupdates"), {"get_updates_buf": ""})
        self.assertEqual(cursor, "QUJD")
        self.assertEqual(batch, [{"sender": OWNER, "id": mid, "context": CONTEXT, "text": "允许 315029"}
                                 for mid in ("17294567891234567890", "18446744073709551615")])
        self.reply({"ret": 0, "get_updates_buf": "", "msgs": []})
        self.assertEqual(ilink.receive(ACCOUNT, cursor), (cursor, []))
        self.assertEqual(self.request("getupdates"), {"get_updates_buf": cursor})

    def test_direct_text_wire_metadata_and_item_id(self):
        item = dict(ITEM, msg_id="v1:15230", text_item={"text": "待审批"},
                    button_item_list=[], at_bot_username_list=[],
                    create_time_ms=1234567890123, update_time_ms=1234567890123)
        msg = dict(MESSAGE, session_id="", group_id="", root_id=0, parent_id=0,
                   delete_time_ms=0, item_list=[item], message_id="1234")
        for mid in ("1234", "15230"):
            self.reply({"msgs": [msg], "get_updates_buf": "next", "sync_buf": "old"})
            info = {}
            cursor, batch = ilink.receive(ACCOUNT, "", info)
            self.assertEqual(cursor, "next")
            self.assertEqual(batch, [dict(sender=OWNER, text="待审批", id=mid, context=CONTEXT)])
            self.assertNotIn(CONTEXT, repr(info))
            msg.pop("message_id", None)
        self.reply({"message_id":"817"})
        self.assertTrue(ilink.send(ACCOUNT, CONTEXT, "暂无待审批请求"))
        for extra in (dict(button_item_list=[{}]), dict(at_bot_username_list=["user"]),
                      dict(button_item_list={}), dict(unknown_metadata=[]), dict(ref_msg={}),
                      dict(msg_id="v1:0")):
            report = {}
            self.assertIsNone(ilink._message(ACCOUNT, dict(msg, item_list=[dict(item, **extra)]), report))
            self.assertIn("忽略", report["inbound"])
            self.assertNotIn(OWNER, repr(report))

    def test_only_plain_completed_owner_messages_to_this_bot(self):
        invalid = [None, {}, dict(MESSAGE, from_user_id="other@im.wechat"),
                   dict(MESSAGE, to_user_id="other@im.bot"), dict(MESSAGE, group_id="group"),
                   dict(MESSAGE, message_type=2), dict(MESSAGE, message_type=True),
                   dict(MESSAGE, message_state=1), dict(MESSAGE, ref_msg={}),
                   dict(MESSAGE, delete_time_ms=123), dict(MESSAGE, context_token=""),
                   dict(MESSAGE, item_list=[ITEM, ITEM]), dict(MESSAGE, item_list=[])]
        for mid in (True, None, 0, 1.5, -3, "01", 2**64, "18446744073709551616"):
            invalid.append(dict(MESSAGE, message_id=mid))
        for item in (None, dict(ITEM, ref_msg={"svr_id": "999"}), dict(ITEM, type=True),
                     dict(ITEM, is_completed=False), dict(ITEM, voice_item={"text": "允许"}),
                     dict(ITEM, text_item={"text": "允许", "ref_msg": {}}),
                     dict(ITEM, text_item={"text": "允许\n另一个操作"}),
                     {"type": 3, "voice_item": {"text": "允许"}}):
            invalid.append(dict(MESSAGE, item_list=[item]))
        self.reply({"ret": 0, "get_updates_buf": "QUJD", "msgs": invalid})
        self.assertEqual(ilink.receive(ACCOUNT, ""), ("QUJD", []))

    def test_send_receipt_and_quoted_replies_preserve_uint64(self):
        target = str(2**64 - 1)
        for value in (target, int(target), "v1:" + target):
            self.reply({"message_id": value})
            self.assertEqual(ilink.send(ACCOUNT, CONTEXT, "单次审批"), target)
        for invalid in (True, False, None, "v1:0", "01", 2**64, -3, 1.5, "123\n", "１２３"):
            self.reply({"message_id": invalid})
            self.assertIsNone(ilink.send(ACCOUNT, CONTEXT, "单次审批"))

        meta = dict(button_item_list=[], at_bot_username_list=[], is_completed=True)
        id_only = dict(meta, type=0, create_time_ms=1774158905123, msg_id="v1:" + target)
        refs = [
            {"svr_id": int(target)},
            {"message_item": id_only},
            {"svr_id": target, "message_item": id_only},
            {"title": "同意", "message_item": dict(ITEM, msg_id=target, text_item={"text": "1"})},
        ]
        for text, ref in zip(("1", "2", "同意", "拒绝"), refs):
            item = dict(meta, type=1, text_item={"text": text}, ref_msg=ref)
            self.reply({"msgs": [dict(MESSAGE, item_list=[item])]})
            _, batch = ilink.receive(ACCOUNT, "")
            self.assertEqual(batch, [dict(sender=OWNER, context=CONTEXT, id=str(MESSAGE["message_id"]),
                                          text=text, quote=target)])
        plain = dict(ITEM, text_item={"text": "1"})
        self.assertNotIn("quote", ilink._message(ACCOUNT, dict(MESSAGE, item_list=[plain])))

    def test_quotes_fail_closed_for_ambiguous_or_untrusted_metadata(self):
        item = dict(ITEM, text_item={"text": "1"}, ref_msg={"svr_id": "123"})
        valid = dict(MESSAGE, item_list=[item])
        bad = [dict(valid, from_user_id=BOT), dict(valid, to_user_id=OWNER),
               dict(valid, group_id="group"), dict(valid, ref_msg=item["ref_msg"]),
               dict(valid, item_list=[item, item]), dict(valid, message_id="123")]
        for text in ("同意 1234", "同意123", "1\n", "1 ", "不同意", "１", "任务 hello"):
            bad.append(dict(valid, item_list=[dict(item, text_item={"text": text})]))
        for ref in (None, [], {}, {"title": "123"}, {"svr_id": "１２３"}, {"svr_id": 2**64},
                    {"svr_id": "123", "partial_text": {}}, {"svr_id": "123", "unknown": []},
                    {"message_item": {"type": 1, "text_item": {"text": "同意 1234"}}}):
            bad.append(dict(valid, item_list=[dict(item, ref_msg=ref)]))
        for nested in (None, {"msg_id": "124"}, {"msg_id": "v1:01"}, {"msg_id": 0},
                       {"msg_id": False}, {"type": True}, {"type": 3}, {"is_completed": False},
                       {"button_item_list": [{}]}, {"at_bot_username_list": ["user"]},
                       {"text_item": {"text": "1", "ref_msg": {}}}, {"ref_msg": {"svr_id": "123"}}):
            ref = dict(svr_id="123", message_item=nested)
            bad.append(dict(valid, item_list=[dict(item, ref_msg=ref)]))
        self.reply({"msgs": bad, "get_updates_buf": "next"})
        self.assertEqual(ilink.receive(ACCOUNT, ""), ("next", []))

    def test_send_with_context_bound_to_owner(self):
        for context in (None, "", " ", [], "line\n"):
            self.assertRaises(ilink.IlinkError, ilink.send, ACCOUNT, context, "审批")
        self.connect.assert_not_called()
        self.reply({"ret": 0, "errmsg": ""})
        ids = set()
        for _ in range(2):
            self.assertFalse(ilink.send(ACCOUNT, CONTEXT, "审批\n仅一次"))
            body = self.request("sendmessage")
            cid = body["msg"].pop("client_id")
            self.assertRegex(cid, r"^mosslab:[0-9]{13}-[0-9a-f]{8}$")
            ids.add(cid)
            self.assertEqual(body, {"msg": {"from_user_id": "", "to_user_id": OWNER,
                                            "message_type": 2, "message_state": 2,
                                            "context_token": CONTEXT, "item_list": [
                                                {"type": 1, "text_item": {"text": "审批\n仅一次"}}]}})
        self.assertEqual(len(ids), 2)

    def test_only_explicit_rate_limits_are_identified_for_backoff(self):
        for status, data in [(429, {}), (200, {"ret": -2, "errmsg": "rate limited"})]:
            self.reply(data, status)
            self.assertRaises(ilink.IlinkRateLimit, ilink.send, ACCOUNT, CONTEXT, "申请")
        for status, data in [(503, {}), (200, {"ret": -2, "errmsg": "prepare failed"})]:
            self.reply(data, status)
            with self.assertRaises(ilink.IlinkError) as caught:
                ilink.send(ACCOUNT, CONTEXT, "申请")
            self.assertNotIsInstance(caught.exception, ilink.IlinkRateLimit)
            self.assertEqual(isinstance(caught.exception, ilink.IlinkUnconfirmed), status==200)
        self.assertEqual(self.connect.call_count, 4)

    def test_idle_poll_is_safe_but_sending_does_not_retry(self):
        self.conn.getresponse.side_effect = socket.timeout(TOKEN)
        self.assertEqual(ilink.poll(QR), {"status": "wait"})
        self.assertEqual(ilink.receive(ACCOUNT, "QUJD"), ("QUJD", []))
        with self.assertRaisesRegex(ilink.IlinkError, "超时") as caught:
            ilink.send(ACCOUNT, CONTEXT, "result")
        self.assertNotIn(TOKEN, str(caught.exception))
        self.assertIsInstance(caught.exception, ilink.IlinkUnconfirmed)
        self.assertEqual(self.connect.call_count, 3)
        self.assertEqual(self.conn.close.call_count, 3)

    def test_http_redirect_and_errors_never_leak_or_retry(self):
        self.reply({"errmsg": TOKEN}, 307)
        self.response.getheader.return_value = "https://evil.example"
        self.assertRaises(ilink.IlinkError, ilink.send, ACCOUNT, CONTEXT, "result")
        self.connect.assert_called_once()
        self.response.read.assert_not_called()
        for data in ({"ret": -14}, {"errcode": -14, "ret": 0}):
            self.reply(data)
            self.assertRaises(ilink.IlinkExpired, ilink.receive, ACCOUNT, "")
        for data in ({"ret": 1, "errmsg": TOKEN}, {"ret": 0, "errcode": 2, "errmsg": TOKEN},
                     b'{"ret":4,"ret":0}', b'[]', TOKEN.encode(), b" " * (ilink._LIMIT + 1)):
            self.reply(data)
            with self.assertRaises(ilink.IlinkError) as caught:
                ilink.receive(ACCOUNT, "")
            self.assertNotIn(TOKEN, str(caught.exception))
        self.conn.request.side_effect = ssl.SSLError(TOKEN)
        with self.assertRaises(ilink.IlinkError) as caught:
            ilink.poll(QR)
        self.assertNotIn(TOKEN, str(caught.exception))


if __name__ == "__main__":
    unittest.main()

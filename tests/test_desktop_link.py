"""Offline provider contract. All SDK calls complete inline, including forwarder shutdown."""
import json
import secrets
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'desktop'))
from ngrok_link import account_settings, connect, traffic_policy


class ProviderContract(unittest.TestCase):
    def setUp(self):
        self.token = secrets.token_urlsafe(32)
        self.config = account_settings('https://test-bridge.ngrok-free.dev/', 'My.Name+Relay@example.org', self.token)

    def test_validates_single_google_address_and_assigned_host(self):
        self.assertEqual(self.config['email'], 'my.name+relay@example.org')
        for host in ('http://demo.ngrok-free.app', '127.0.0.1', 'x.ngrok-free.app.example.org', 'demo.ngrok-free.app:4040', '*.ngrok.app', 'a.ngrok-free.app/path'):
            with self.subTest(host=host), self.assertRaises(ValueError):
                account_settings(host, self.config['email'], self.token)
        for email in ('*@example.org','@example.org','a@b.com,b@c.com','a@b.com\nsecond@b.com'):
            with self.subTest(email=email), self.assertRaises(ValueError):
                account_settings(self.config['domain'], email, self.token)

    def fixture(self):
        sdk, session, builder = Mock(), Mock(), Mock()
        base = sdk.SessionBuilder.return_value
        base.authtoken.return_value = base
        base.handle_heartbeat.return_value = base.handle_disconnection.return_value = base
        base.connect = AsyncMock(return_value=session)
        session.http_endpoint.return_value = builder
        session.close = AsyncMock()
        builder.scheme.return_value = builder.domain.return_value = builder.traffic_policy.return_value = builder
        return sdk, base, session, builder

    def attempt(self, sdk, report):
        # No event loop or sockets. A pending wait is a test failure with these immediate mocks.
        task = connect(self.config, sdk, report)
        try:
            task.send(None)
            self.fail('forwarding task did not finish')
        finally:
            task.close()

    def test_provider_attempt_has_exact_policy_https_and_loopback_destination(self):
        sdk, _, session, builder = self.fixture()
        builder.listen_and_forward = AsyncMock(side_effect=ConnectionError('offline acceptance boundary'))
        report = Mock()
        with self.assertRaises(ConnectionError):
            self.attempt(sdk, report)
        session.close.assert_awaited_once()
        builder.scheme.assert_called_once_with('HTTPS')
        builder.domain.assert_called_once_with('test-bridge.ngrok-free.dev')
        actual = json.loads(builder.traffic_policy.call_args.args[0])['on_http_request']
        self.assertEqual(actual[0], {'actions':[{'type':'oauth','config':{'provider':'google'}}]})
        self.assertEqual(actual[1], {'expressions':['!(actions.ngrok.oauth.identity.email in ["my.name+relay@example.org"])'],
                                    'actions':[{'type':'deny','config':{'status_code':403}}]})
        builder.listen_and_forward.assert_awaited_once_with('http://127.0.0.1:8791')
        report.assert_not_called()
        self.assertNotIn(self.token, json.dumps(traffic_policy(self.config['email'])))

    def test_only_confirmed_listener_is_online_and_termination_clears_it(self):
        for termination in (None, ConnectionError('forwarding ended')):
            with self.subTest(termination=termination):
                sdk, base, session, builder = self.fixture()
                events, listener = [], Mock()
                listener.url.return_value = 'https://' + self.config['domain']
                listener.close = AsyncMock()
                def finished():
                    base.handle_disconnection.call_args.args[0]('endpoint', 'offline')
                    base.handle_heartbeat.call_args.args[0](15)
                    if termination:
                        raise termination
                listener.join = AsyncMock(side_effect=finished)
                builder.listen_and_forward = AsyncMock(return_value=listener)
                with self.assertRaises(ConnectionError):
                    self.attempt(sdk, events.append)
                base.handle_heartbeat.call_args.args[0](23)
                self.assertEqual(events, ['online', 'reconnecting', 'online'])
                listener.join.assert_awaited_once()
                listener.close.assert_awaited_once()
                session.close.assert_awaited_once()

    def test_unexpected_listener_is_closed_even_if_cleanup_fails(self):
        sdk, _, session, builder = self.fixture()
        listener, report = Mock(), Mock()
        listener.url.return_value = 'https://other.ngrok-free.dev'
        listener.close = AsyncMock(side_effect=ConnectionError())
        builder.listen_and_forward = AsyncMock(return_value=listener)
        with self.assertRaises(ConnectionError):
            self.attempt(sdk, report)
        report.assert_not_called()
        listener.join.assert_not_called()
        session.close.assert_awaited_once()

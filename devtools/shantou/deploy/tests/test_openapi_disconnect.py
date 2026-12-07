"""在应用 Python 容器内验证真实 SSE 断连对后台 run 的取消。

CANCEL_SERVICE_SOURCE=/tmp/service-after.py python test_openapi_disconnect.py
"""
import ast
import asyncio
import json
import logging
import os
import time
import unittest
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace

import anyio
from starlette.responses import StreamingResponse


class DisconnectTests(unittest.IsolatedAsyncioTestCase):
    def generator(self, *, enabled=True, completed=False):
        tree = ast.parse(Path(os.environ['CANCEL_SERVICE_SOURCE']).read_text())
        node = next(n for n in ast.walk(tree) if isinstance(n, ast.AsyncFunctionDef) and n.name == 'event_generator')
        records = []

        @asynccontextmanager
        async def session():
            records.append(('session',))
            yield 'fresh-db'

        async def cancel(**kwargs):
            records.append(('cancel', kwargs))
            await asyncio.sleep(0.01)

        async def log(**kwargs):
            records.append(('log', kwargs))

        async def events(**kwargs):
            if completed:
                yield 'event: end\ndata: {"payload":{"status":"completed"}}\n\n'
            else:
                await asyncio.Event().wait()
                yield ''

        namespace = dict(asyncio=asyncio, anyio=anyio, json=json, time=time,
                         run_id='owned-run', thread_id='owned-thread', request_id='owned-request',
                         acting_uid='owned-user', conversation_title='test', started_at=0, started=time.perf_counter(),
                         cancel_on_disconnect=enabled, pg_manager=SimpleNamespace(get_async_session_context=session),
                         cancel_agent_run_view=cancel, _update_call_log=log,
                         logger=logging.getLogger('disconnect-test'), stream_agent_run_events=events,
                         format_shanghai_datetime=lambda value: '', utc_now_naive=lambda: 0,
                         _parse_sse_terminal=lambda value: ('end', 'completed'),
                         _resolve_stream_log_outcome=lambda value: (200, None))
        exec(compile(ast.Module(body=[node], type_ignores=[]), '<actual-event-generator>', 'exec'), namespace)
        return namespace['event_generator'](), records

    async def disconnect(self, enabled):
        generator, records = self.generator(enabled=enabled)
        sent = asyncio.Event()

        async def send(message):
            if message['type'] == 'http.response.body':
                sent.set()

        async def receive():
            await sent.wait()
            return {'type': 'http.disconnect'}

        response = StreamingResponse(generator, media_type='text/event-stream')
        await response({'type': 'http', 'asgi': {'version': '3.0', 'spec_version': '2.0'}}, receive, send)
        return records

    async def test_voice_disconnect_cancels_owned_run_under_asgi_cancel_scope(self):
        records = await self.disconnect(True)
        calls = [value for name, *rest in records if name == 'cancel' for value in rest]
        self.assertEqual(calls, [{'run_id': 'owned-run', 'current_uid': 'owned-user', 'db': 'fresh-db'}])
        self.assertTrue(any(row[0] == 'log' for row in records))

    async def test_other_callers_keep_existing_background_behavior(self):
        self.assertFalse(any(row[0] == 'cancel' for row in await self.disconnect(False)))

    async def test_completed_run_is_not_cancelled(self):
        generator, records = self.generator(completed=True)
        async for _ in generator:
            pass
        self.assertFalse(any(row[0] == 'cancel' for row in records))

    async def test_close_immediately_after_metadata_also_cancels(self):
        generator, records = self.generator()
        await generator.__anext__()
        await generator.aclose()
        self.assertEqual(sum(row[0] == 'cancel' for row in records), 1)


if __name__ == '__main__':
    unittest.main()

"""验证同步知识检索不会阻塞整个 Worker 的取消信号。"""
import ast
import asyncio
import inspect
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

class RetrievalTests(unittest.IsolatedAsyncioTestCase):
    def function(self):
        tree=ast.parse(Path(os.environ['CHAT_SERVICE_SOURCE']).read_text())
        node=next(n for n in ast.walk(tree) if isinstance(n,ast.AsyncFunctionDef) and n.name=='_auto_search_kb_context')
        namespace={'asyncio':asyncio,'inspect':inspect}
        exec(compile(ast.Module(body=[node],type_ignores=[]),'<actual-retriever>','exec'),namespace)
        return namespace[node.name]

    async def test_sync_retriever_does_not_block_cancellation(self):
        release=threading.Event()
        def retriever(query):
            release.wait(1)
            return {'results':[]}
        async def databases(uid):return {'databases':[{'kb_id':'test-kb'}]}
        kb=SimpleNamespace(get_databases_by_uid=databases,get_retrievers=lambda:{'test-kb':{'retriever':retriever}})
        with patch.dict(sys.modules,{'yuxi':SimpleNamespace(knowledge_base=kb)}):
            task=asyncio.create_task(self.function()('test',{},'test-user'))
            started=time.perf_counter()
            try:
                await asyncio.sleep(.05)
                self.assertLess(time.perf_counter()-started,.4,'同步检索阻塞了取消信号所在事件循环')
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):await task
            finally:
                release.set()
                await asyncio.gather(task,return_exceptions=True)

    async def test_async_retriever_behavior_is_preserved(self):
        async def retriever(query):return {'results':[{'content':'test content'}]}
        async def databases(uid):return {'databases':[{'kb_id':'test-kb'}]}
        kb=SimpleNamespace(get_databases_by_uid=databases,get_retrievers=lambda:{'test-kb':{'retriever':retriever}})
        with patch.dict(sys.modules,{'yuxi':SimpleNamespace(knowledge_base=kb)}):
            result=await self.function()('test',{},'test-user')
        self.assertIn('test content',result)

if __name__=='__main__':unittest.main()

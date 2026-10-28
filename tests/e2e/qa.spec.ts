import { test, expect } from '@playwright/test';

const url = 'http://127.0.0.1:3001/shantou/ai-qa/';
test.beforeAll(async ({ request }) => {
  // Vite 就绪可能早于 SDK 构建与后端启动，独立等待静态页所在的服务。
  await expect
    .poll(
      async () => {
        try {
          return (await request.get('http://127.0.0.1:3001/api/health')).status();
        } catch {
          return 0;
        }
      },
      { timeout: 20000 },
    )
    .toBe(200);
});

test('文字页流式问答、追问上下文和桌面/手机布局，不加载语音资源', async ({ page }) => {
  const requests: string[] = [],
    errors: string[] = [],
    sockets: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('websocket', (socket) => sockets.push(socket.url()));
  await page.goto(url);
  await expect(page.getByRole('heading', { name: '关于陕投，你想了解什么？' })).toBeVisible();
  await page.screenshot({ path: '.runtime/qa-desktop.png', fullPage: true });
  const input = page.getByRole('textbox', { name: '输入你的问题' });
  await page.getByRole('button', { name: '了解陕投集团 集团概况与主要业务是什么？' }).click();
  await expect(input).toHaveValue('请介绍陕投集团的基本情况和主要业务。');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.locator('.message.assistant .message-content')).toContainText('收到', {
    timeout: 15000,
  });
  await expect(page.getByRole('button', { name: '复制回答' })).toBeVisible({ timeout: 30000 });
  let sent: { messages: { role: string; content: string }[] } | undefined;
  await page.route('**/api/qa', async (route) => {
    sent = route.request().postDataJSON();
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'event: delta\ndata: {"text":"这是接着上一轮的回答。"}\n\nevent: done\ndata: {"text":"这是接着上一轮的回答。"}\n\n',
    });
  });
  await input.fill('能具体说说吗？');
  await input.press('Enter');
  await expect(page.locator('.message.assistant').last()).toContainText('这是接着上一轮的回答。');
  expect(sent!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  expect(sent!.messages[0].content).toContain('请介绍陕投集团');
  expect(sent!.messages[2].content).toBe('能具体说说吗？');
  await page.screenshot({ path: '.runtime/qa-conversation.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByRole('button', { name: '发送' })).toBeVisible();
  await page.screenshot({ path: '.runtime/qa-mobile-conversation.png', fullPage: true });
  await page.getByRole('button', { name: '新建对话', exact: true }).click();
  await expect(page.locator('.message')).toHaveCount(0);
  await expect(page.getByRole('heading')).toBeVisible();
  await page.screenshot({ path: '.runtime/qa-mobile.png', fullPage: true });
  expect(
    requests.some((request) =>
      /\/sdk\/|\/api\/(sessions|config)|\/models\/|\/vendor\//.test(request),
    ),
  ).toBe(false);
  expect(sockets).toEqual([]);
  expect(errors).toEqual([]);
});

test('失败可重试，回答按文字显示，服务密钥不出现在网页', async ({ page }) => {
  let attempts = 0;
  await page.route('**/api/qa', async (route) => {
    attempts++;
    if (attempts === 1) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: '{"error":"问答服务暂不可用，请稍后重试。"}',
      });
      return;
    }
    const text = '<img src=x onerror=alert(1)> 这是安全显示的文字。';
    await route.fulfill({
      contentType: 'text/event-stream',
      body: `event: delta\ndata: ${JSON.stringify({ text })}\n\nevent: done\ndata: ${JSON.stringify({ text })}\n\n`,
    });
  });
  await page.goto(url);
  await page.getByRole('textbox').fill('你好');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.getByRole('alert')).toContainText('暂不可用');
  await page.getByRole('button', { name: '重新生成' }).click();
  await expect(page.locator('.message.assistant')).toContainText('这是安全显示的文字');
  await expect(page.locator('.message.user')).toHaveCount(1);
  await expect(page.locator('.message.assistant .message-content img')).toHaveCount(0);
  await expect(page.locator('.message.user .message-icon')).toHaveCount(0);
  await expect(page.locator('.message.assistant .message-icon')).toHaveAttribute(
    'src',
    '../ai-avatar/ai-avatar.svg',
  );
  expect(await page.content()).not.toMatch(/yxpub_[a-zA-Z0-9]{20,}|yxkey_[a-zA-Z0-9]{20,}/);
});

test('停止生成和新建对话不会被旧请求回填', async ({ page }) => {
  await page.goto(url);
  const input = page.getByRole('textbox');
  await input.fill('介绍陕投集团');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.locator('.message.assistant .message-content')).toContainText('收到', {
    timeout: 15000,
  });
  await page.getByRole('button', { name: '停止生成' }).click();
  await expect(page.locator('.message-status')).toHaveText('已停止生成');
  const stopped = await page.locator('.message.assistant .message-content').innerText();
  await page.waitForTimeout(150);
  await expect(page.locator('.message.assistant .message-content')).toHaveText(stopped);
  await input.fill('第二个问题');
  await page.getByRole('button', { name: '发送' }).click();
  await page.getByRole('button', { name: '新建对话', exact: true }).click();
  await expect(page.locator('.message')).toHaveCount(0);
  await page.waitForTimeout(150);
  await expect(page.locator('.message')).toHaveCount(0);
  await expect(page.getByRole('heading')).toBeVisible();
});

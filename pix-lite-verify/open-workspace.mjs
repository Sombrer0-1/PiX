
import puppeteer from 'puppeteer-core';
import fs from 'fs';

const browser = await puppeteer.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-gpu', '--window-size=1280,900'],
  defaultViewport: { width: 1280, height: 900 },
});
const page = await browser.newPage();
page.setDefaultTimeout(20000);
const logs = [];
page.on('console', (msg) => logs.push('console:' + msg.type() + ':' + msg.text()));
page.on('pageerror', (err) => logs.push('pageerror:' + err.message));

await page.goto('http://127.0.0.1:8787/', { waitUntil: 'networkidle0' });
await page.waitForSelector('text/打开工作目录', { timeout: 15000 }).catch(() => {});
// Vuetify button text
const openBtn = await page.evaluateHandle(() => {
  const buttons = [...document.querySelectorAll('button, .v-btn')];
  return buttons.find((b) => (b.textContent || '').includes('打开工作目录')) || null;
});
if (!openBtn) {
  await page.screenshot({ path: '/workspace/pix-lite-shots/fail-no-open-btn.png', fullPage: true });
  console.log('FAIL no open button');
  console.log(logs.join('\n'));
  await browser.close();
  process.exit(1);
}
await openBtn.asElement().click();
await page.waitForSelector('input', { timeout: 5000 });
// Fill the path field - last text field in dialog
await page.evaluate(() => {
  const inputs = [...document.querySelectorAll('input')];
  const input = inputs.find((i) => (i.getAttribute('placeholder') || '').includes('/home') || (i.closest('.v-card') && i.type === 'text')) || inputs[inputs.length - 1];
  input.focus();
  input.value = '/tmp/pix-work';
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.screenshot({ path: '/workspace/pix-lite-shots/dialog-filled.png' });
// Click 打开 in dialog actions
await page.evaluate(() => {
  const buttons = [...document.querySelectorAll('button, .v-btn')];
  const btn = buttons.find((b) => (b.textContent || '').trim() === '打开' || ((b.textContent || '').includes('打开') && !(b.textContent || '').includes('工作目录')));
  if (!btn) throw new Error('no confirm open button');
  btn.click();
});
// Wait for workspace route / UI
await page.waitForFunction(() => location.pathname.includes('workspace') || document.body.innerText.includes('新建会话') || document.body.innerText.includes('Agent 对话'), { timeout: 30000 });
await page.screenshot({ path: '/workspace/pix-lite-shots/workspace-opened.png', fullPage: true });
const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 2000));
console.log('PATH', await page.evaluate(() => location.pathname + location.hash));
console.log('BODY_SNIP\n' + bodyText);
console.log('HAS_BRIDGE_ERR', bodyText.includes('后端桥接尚未连接') || bodyText.includes('应用接口不可用'));
console.log('HAS_TEAM', /团队会话|圆桌讨论|电脑操控/.test(bodyText));
console.log('HAS_WORKSPACE', bodyText.includes('新建会话') || bodyText.includes('Agent 对话') || bodyText.includes('/tmp/pix-work'));
console.log('LOGS\n' + logs.slice(-20).join('\n'));
await browser.close();

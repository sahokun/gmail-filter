// PLAYWRIGHT_MODULE=/path/to/playwright node tests/browser.cjs
// Googleサービスを模擬したUIテスト。Google認証・Safari実機の検証ではない。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('about:blank');
    await page.evaluate(() => {
      const malicious = '<img src=x onerror="window.injected=true">';
      const records = Array.from({ length: 169 }, (_, i) => ({
        id: 'filter-' + i,
        criteria: 'From: sender' + i + '@example.com\n件名: ' + (i === 0 ? malicious : '注文のお知らせ'),
        actions: 'ラベルを付ける: ' + (i === 0 ? '特別なラベル' : '買い物') + '\n受信トレイをスキップ',
        raw: { id: 'filter-' + i, criteria: { from: 'sender' + i + '@example.com', subject: malicious }, action: { addLabelIds: ['Label_1'] } }
      }));
      window.testApi = { calls: [], failImport: false, delay: 5, snapshots: [], records };
      function invoke(name, argument) {
        const a = window.testApi;
        a.calls.push(name);
        if (name === 'getModuleVersions') return {actual:{'Code.gs':'1.1.3','Rules.gs':'1.0.0','Manager.gs':'1.1.2','Restore.gs':'1.0.0','Index.html':'4.12','Import.html':'1.1'},expected:{'Code.gs':'1.1.3','Rules.gs':'1.0.0','Manager.gs':'1.1.2','Restore.gs':'1.0.0','Index.html':'4.12','Import.html':'1.1'}};
        if (name === 'getAppState') return { owner: 'owner@example.com', version: 'import-1', snapshots: a.snapshots, incomplete: 0, invalid: 0 };
        if (name === 'importFilters') {
          if (a.failImport) throw new Error('模擬の保存失敗');
          const id = a.snapshots.length + 1;
          const info = { sheetId: id, sheetName: '取込_' + id, snapshotId: 'uuid-' + id, count: 169, completedAt: new Date().toISOString() };
          a.snapshots.unshift(info);
          return { info, filters: a.records };
        }
        if (name === 'loadSnapshot') return { info: a.snapshots.find(s => s.sheetId === argument), filters: a.records };
        throw new Error('Unexpected method');
      }
      function runner(ok, bad) {
        const methods = {
          withSuccessHandler: handler => runner(handler, bad),
          withFailureHandler: handler => runner(ok, handler)
        };
        for (const name of ['getAppState', 'loadSnapshot', 'importFilters', 'getModuleVersions']) methods[name] = argument => {
          setTimeout(() => { try { ok(JSON.parse(JSON.stringify(invoke(name, argument)))); } catch (error) { bad(error); } }, window.testApi.delay);
        };
        return methods;
      }
      window.google = { script: { run: runner() } };
    });
    await page.setContent(fs.readFileSync(path.join(__dirname, '../app/Import.html'), 'utf8'));
    await page.getByText('準備できました。', { exact: true }).waitFor();
    await page.waitForFunction(()=>document.getElementById('module-list').textContent.includes('Import.html: 1.1'));
    await page.locator('#import').click();
    await page.getByText('169件を取り込みました。Gmailの設定は変更していません。', { exact: true }).waitFor();
    assert.equal(await page.locator('.filter').count(), 30);
    assert.equal(await page.locator('#filters img').count(), 0);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    await page.locator('#search').fill('特別なラベル');
    assert.equal(await page.locator('.filter').count(), 1);
    await page.locator('.filter summary').first().click();
    assert.ok((await page.locator('.filter').innerText()).includes('<img src=x'));
    await page.locator('#search').fill('存在しない送信元');
    await page.getByText('一致するフィルタはありません。', { exact: true }).waitFor();
    await page.locator('#search').fill('');
    await page.locator('#more').click();
    assert.equal(await page.locator('.filter').count(), 60);
    await page.locator('#reload').click();
    await page.getByText('保存した内容を表示しました。', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => testApi.calls.filter(x => x === 'importFilters').length), 1);
    await page.locator('#import').click();
    await page.getByText('169件を取り込みました。Gmailの設定は変更していません。', { exact: true }).waitFor();
    assert.equal(await page.locator('#snapshots option').count(), 2);
    await page.locator('#snapshots').selectOption('1');
    await page.getByText('保存した内容を表示しました。', { exact: true }).waitFor();
    await page.evaluate(() => { testApi.failImport = true; });
    await page.locator('#import').click();
    await page.getByText('模擬の保存失敗', { exact: true }).waitFor();
    assert.equal(await page.locator('.filter').count(), 30);
    assert.equal(await page.locator('#import').isEnabled(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    fs.mkdirSync(path.join(__dirname, '../artifacts'), { recursive: true });
    await page.screenshot({ path: path.join(__dirname, '../artifacts/import-mobile.png'), fullPage: false });
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    assert.deepEqual(errors, []);
    console.log('UI checks passed: 169 filters, search, details, HTML escaping, pagination, reload, history, failure recovery, 390px/1280px layout.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });

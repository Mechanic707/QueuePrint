/** Actual local DOCX conversion + Electron UI regression. No print jobs. */
const path = require('node:path');
const fs = require('node:fs/promises');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { PDFDocument } = require('pdf-lib');
const { _electron } = require(process.env.QUEUEPRINT_PLAYWRIGHT || 'playwright');
const { createDocx } = require('./docx-fixture.cjs');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.qa', 'docx', randomUUID());

(async () => {
  const fixture = path.join(output, 'DOCX样例'), nested = path.join(fixture, '子目录');
  await fs.mkdir(nested, { recursive: true });
  const icon = await fs.readFile(path.join(root, 'assets', 'icon.png'));
  const sources = { main: path.join(fixture, '1_正文.docx'), pdf: path.join(fixture, '2_附件.pdf'),
    image: path.join(fixture, '10_图片.png'), wide: path.join(nested, '1_横向.docx'), bad: path.join(nested, '2_损坏.docx'),
    lock: path.join(fixture, '~$正文.docx') };
  await fs.writeFile(sources.main, createDocx({ imageBytes: icon }));
  await fs.writeFile(sources.wide, createDocx({ pages: 1, landscape: true, label: 'Landscape fixture' }));
  const pdf = await PDFDocument.create(); pdf.addPage([595.28, 841.89]).drawText('Generated PDF attachment', { x: 35, y: 760, size: 18 });
  await fs.writeFile(sources.pdf, await pdf.save()); await fs.writeFile(sources.image, icon);
  await fs.writeFile(sources.bad, 'Generated invalid DOCX fixture'); await fs.writeFile(sources.lock, 'Word lock file fixture');
  const originals = new Map(await Promise.all(Object.values(sources).map(async file => [file, await fs.readFile(file)])));
  const env = { ...process.env, QUEUEPRINT_QA: '1', QUEUEPRINT_TEST_USER_DATA: path.join(output, 'user-data') };
  delete env.ELECTRON_RUN_AS_NODE;
  const electron = await _electron.launch({ executablePath: process.env.QUEUEPRINT_QA_EXE || require('electron'), args: process.env.QUEUEPRINT_QA_EXE ? [] : [root], env, timeout: 60000 });
  const report = { passed: false, actualPrinting: false, screenshots: [] };
  let page;
  try {
    page = await electron.firstWindow(); const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.locator('#qp-file-count').waitFor();
    await page.waitForFunction(() => document.querySelector('#qp-printer')?.options[0]?.textContent !== '正在读取打印机…');
    await electron.evaluate(({ ipcMain, BrowserWindow, dialog }, directory) => {
      const qa = globalThis.__queueprintQA; if (!qa?.docx) throw new Error('Isolated DOCX QA process required.');
      globalThis.__docxQA = { plans: [], requests: [], bytes: {}, importCalls: 0 };
      const byteReader = qa.registry.bytes.bind(qa.registry);
      ipcMain.removeHandler('qp:file-bytes');
      ipcMain.handle('qp:file-bytes', async (_event, id) => {
        const state = globalThis.__docxQA; state.bytes[id] = (state.bytes[id] || 0) + 1;
        return byteReader(id);
      });
      // Use production PrintQueue preparation and progress, with the final native
      // print call replaced before any confirmation can send a real job.
      qa.queue.runNative = async request => {
        if (request.command !== 'print') throw new Error('Unexpected QA queue command.');
        const state = globalThis.__docxQA; state.requests.push(structuredClone(request));
        return { jobs: [{ jobId: 9800 + state.requests.length, documentName: 'QueuePrint DOCX simulated receipt', status: 'submitted' }] };
      };
      ipcMain.removeHandler('qp:print');
      ipcMain.handle('qp:print', async (_event, plan) => {
        globalThis.__docxQA.plans.push(structuredClone(plan)); return qa.queue.submit(plan);
      });
      ipcMain.removeHandler('qp:printers');
      ipcMain.handle('qp:printers', () => [{ name: 'QueuePrint DOCX 示例打印机', isDefault: true, color: true, duplex: true,
        paperSizes: [{ name: 'A4', kind: 'A4', width: 827, height: 1169 }, { name: 'A5', kind: 'A5', width: 583, height: 827 }] }]);
      ipcMain.removeHandler('qp:page-layout');
      ipcMain.handle('qp:page-layout', (_event, value) => {
        let [width, height] = value.settings.paper === 'A5' ? [583, 827] : [827, 1169];
        const landscape = value.settings.orientation === 'landscape'; if (landscape) [width, height] = [height, width];
        return { paper: { width, height }, printableArea: { x: 20, y: 20, width: width - 40, height: height - 40 }, landscape, dimensionUnit: 'hundredths-inch' };
      });
      dialog.showOpenDialog = async () => { globalThis.__docxQA.importCalls++; return { canceled: false, filePaths: [directory] }; };
      const window = BrowserWindow.getAllWindows()[0]; window.setContentSize(1360, 960); window.showInactive();
    }, fixture);
    await page.locator('[data-action="refresh-printers"]').click();
    await page.locator('#qp-printer option[value="QueuePrint DOCX 示例打印机"]').waitFor({ state: 'attached' });
    const client = await page.context().newCDPSession(page);
    async function dropFiles(files) {
      const box = await page.locator('.qp-queue').boundingBox(), data = { items: [], files, dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) await client.send('Input.dispatchDragEvent', { type, x: box.x + box.width / 2, y: box.y + 150, data });
    }
    await dropFiles([fixture, sources.main]);
    await page.waitForFunction(() => document.querySelector('#qp-file-count').textContent === '5' && !document.querySelector('[data-action="import-files"]').disabled, null, { timeout: 240000 });
    assert.deepEqual(await page.locator('.qp-file-name').allTextContents(), ['1_正文.docx', '2_附件.pdf', '10_图片.png', '1_横向.docx', '2_损坏.docx']);
    assert.equal(await page.locator('.qp-file-name').filter({ hasText: '~$' }).count(), 0, 'Word lock files must be skipped.');
    const descriptions = await electron.evaluate(() => [...globalThis.__queueprintQA.registry.files.values()].map(file => ({ ...file })));
    const get = name => descriptions.find(file => file.name === name);
    const main = get('1_正文.docx'), wide = get('1_横向.docx'), bad = get('2_损坏.docx');
    assert.equal(main.kind, 'docx'); assert.equal(wide.kind, 'docx');
    assert.ok(bad.error && !bad.pages, 'A corrupt DOCX must remain an isolated, non-printable row.');
    for (const file of descriptions) {
      assert.equal('printPath' in file, false, 'Private cache paths must not become public registry descriptors.');
    }
    const picker = page.locator('#qp-preview-file-select');
    const count = async n => page.waitForFunction(n => document.querySelector('#qp-file-count').textContent === String(n), n);
    async function preserveSources() { for (const [file, bytes] of originals) assert.deepEqual(await fs.readFile(file), bytes, 'DOCX import/preview/print preparation must preserve source bytes.'); }
    async function capture(name) {
      await page.mouse.move(940, 30); if (await page.locator('#qp-announcement').isVisible()) await page.locator('#qp-announcement').waitFor({ state: 'hidden', timeout: 10000 });
      report.captureState = await page.evaluate(() => {
        const view = document.querySelector('#qp-preview-view'), stage = document.querySelector('#qp-paper-stage'), canvas = document.querySelector('#qp-pdf-canvas');
        return { viewport: { width: innerWidth, height: innerHeight, ratio: devicePixelRatio }, fonts: document.fonts.status,
          preview: { ...view.dataset }, stage: { width: stage.clientWidth, height: stage.clientHeight },
          canvas: { width: canvas.width, height: canvas.height, hidden: canvas.hidden } };
      });
      await page.screenshot({ path: path.join(output, name), scale: 'css', animations: 'disabled', timeout: 60000 }); report.screenshots.push(path.relative(root, path.join(output, name)).replaceAll('\\', '/'));
    }
    if (main.error || wide.error) {
      const message = main.error || wide.error;
      assert.match(message, /安装.*(?:Word|WPS|LibreOffice)|未检测到.*(?:Word|WPS|LibreOffice)/i, 'An available but broken conversion must fail QA, not be treated as a missing engine.');
      if (process.env.QUEUEPRINT_QA_REQUIRE_DOCX_ENGINE === '1') throw new Error('Actual DOCX conversion is required: ' + message);
      assert.equal(await page.locator(`[data-check-file="${main.id}"]`).isDisabled(), true);
      assert.equal(await page.locator(`[data-check-file="${wide.id}"]`).isDisabled(), true);
      assert.equal(await page.locator('#qp-total-files').innerText(), '2', 'PDF/image imports must remain usable without a DOCX engine.');
      await preserveSources(); await capture('missing-converter.png'); assert.deepEqual(errors, []);
      Object.assign(report, { passed: true, conversionSkipped: true, reason: 'No supported local DOCX engine', missingConverterHandled: true, sourceBytesPreserved: true, pageErrors: errors });
      console.log(JSON.stringify(report)); return;
    }
    assert.equal(main.pages, 2); assert.equal(wide.pages, 1); assert.ok(wide.width > wide.height, 'Converted DOCX landscape page must retain its orientation.');
    assert.equal(await page.locator('#qp-total-pages').innerText(), '5');
    const artifact = await electron.evaluate(async (_electron, id) => {
      const qa = globalThis.__queueprintQA, file = await qa.registry.assertUnchanged(id), bytes = await qa.registry.bytes(id);
      return { sourcePath: file.path, printPath: file.printPath, mimeKind: bytes.kind, signature: Array.from(bytes.bytes.slice(0, 5)), stats: qa.docx.stats };
    }, main.id);
    assert.equal(artifact.sourcePath, sources.main); assert.equal(path.extname(artifact.printPath).toLowerCase(), '.pdf'); assert.notEqual(artifact.printPath, sources.main);
    assert.equal(artifact.mimeKind, 'pdf'); assert.equal(Buffer.from(artifact.signature).toString('ascii'), '%PDF-'); assert.equal(artifact.stats.conversionCount, 2);
    report.engine = main.conversionEngine;
    await page.locator(`[data-file="${main.id}"]`).click(); await page.locator('[data-action="view-preview"]').click();
    await page.waitForFunction(id => { const view = document.querySelector('#qp-preview-view'); return view.dataset.fileId === id && view.dataset.loading === 'false' && !document.querySelector('#qp-pdf-canvas').hidden; }, main.id);
    assert.equal(await page.locator('#qp-preview-page-count').innerText(), '2');
    await capture('docx-first-page.png');
    await page.locator('[data-action="next-page"]').click();
    await page.waitForFunction(() => document.querySelector('#qp-preview-view').dataset.loading === 'false' && document.querySelector('#qp-preview-view').dataset.page === '2');
    const ink = await page.locator('#qp-pdf-canvas').evaluate(canvas => {
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data; let pixels = 0;
      for (let index = 0; index < data.length; index += 4) if (data[index] < 230 || data[index + 1] < 230 || data[index + 2] < 230) pixels++;
      return pixels;
    });
    assert.ok(ink > 100, 'Actual DOCX preview must contain rendered page content.');
    const statistics = await electron.evaluate(() => globalThis.__queueprintQA.docx.stats);
    await page.locator('#qp-zoom-percent').fill('137'); await page.locator('#qp-zoom-percent').press('Enter');
    await page.waitForFunction(() => document.querySelector('#qp-preview-view').dataset.loading === 'false' && Number(document.querySelector('#qp-preview-view').dataset.zoomPercent) === 137);
    assert.equal((await electron.evaluate(() => globalThis.__queueprintQA.docx.stats)).conversionCount, statistics.conversionCount, 'Zooming must not reconvert Word documents.');
    await capture('docx-preview.png');
    await page.locator('#qp-page-ranges').fill('2'); await page.locator('#qp-page-ranges').press('Tab');
    await page.locator('#qp-file-copies').fill('3'); await page.locator('#qp-file-copies').press('Tab');
    assert.equal(await page.locator('#qp-total-pages').innerText(), '6', 'DOCX page ranges and per-file copies must feed the real plan.');
    await page.locator('[data-action="confirm-print"]').click(); await page.locator('[data-action="submit-print"]').click();
    await page.waitForFunction(() => document.querySelector('#qp-batch-status').textContent.includes('任务已提交'), null, { timeout: 30000 });
    const captured = await electron.evaluate(() => ({ plan: globalThis.__docxQA.plans.at(-1), requests: globalThis.__docxQA.requests }));
    const nativeDocuments = captured.requests.flatMap(request => request.documents);
    const mainCopies = nativeDocuments.filter(document => document.fileId === main.id);
    assert.equal(mainCopies.length, 3); assert.ok(mainCopies.every(document => document.path === artifact.printPath && JSON.stringify(document.pages) === '[2]'));
    assert.ok(nativeDocuments.every(document => !/\.docx$/i.test(document.path)), 'Native print must receive converted PDFs, never DOCX source paths.');
    assert.ok(nativeDocuments.some(document => document.path === sources.pdf)); assert.ok(nativeDocuments.some(document => document.path === sources.image));
    assert.deepEqual([...new Set(captured.plan.units.map(unit => unit.fileId))], [main.id, get('2_附件.pdf').id, get('10_图片.png').id, wide.id]);
    await page.locator('#qp-close-progress-button').click(); await preserveSources();
    const conversions = (await electron.evaluate(() => globalThis.__queueprintQA.docx.stats)).conversionCount;
    await page.locator('[data-action="import-folder"]').first().click();
    await page.waitForFunction(() => !document.querySelector('[data-action="import-files"]').disabled, null, { timeout: 240000 });
    assert.equal((await electron.evaluate(() => globalThis.__queueprintQA.docx.stats)).conversionCount, conversions, 'Unchanged re-import must reuse the converted PDF.');
    assert.equal(await page.locator('#qp-file-count').innerText(), '5');
    assert.equal(await page.locator('#qp-file-copies').inputValue(), '3');
    await fs.writeFile(sources.main, createDocx({ pages: 3, imageBytes: icon, label: 'Updated document' }));
    originals.set(sources.main, await fs.readFile(sources.main));
    const changedError = await page.evaluate(id => window.queueprint.getFileBytes(id).then(() => '', error => error.message), main.id);
    assert.match(changedError, /变化|重新导入/);
    await electron.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, sources.main);
    await dropFiles([sources.main]);
    await page.waitForFunction(id => document.querySelector(`[data-drag-file="${id}"] .qp-pages-cell`)?.textContent === '3'
      && !document.querySelector('[data-action="import-files"]').disabled, main.id, { timeout: 240000 });
    const refreshed = await electron.evaluate((_electron, id) => ({ file: globalThis.__queueprintQA.registry.get(id), stats: globalThis.__queueprintQA.docx.stats }), main.id);
    assert.equal(refreshed.file.id, main.id); assert.equal(refreshed.file.pages, 3); assert.equal(refreshed.stats.conversionCount, conversions + 1);
    await page.waitForFunction(() => document.querySelector('#qp-preview-page-count').textContent === '3' && document.querySelector('#qp-preview-view').dataset.loading === 'false');
    await page.locator('#qp-preview-remove-file').click(); await count(4); assert.deepEqual(await fs.readFile(sources.main), originals.get(sources.main));
    await page.locator('[data-action="import-files"]').click();
    await page.waitForFunction(() => document.querySelector('#qp-file-count').textContent === '5' && !document.querySelector('[data-action="import-files"]').disabled, null, { timeout: 240000 });
    assert.equal((await electron.evaluate(() => globalThis.__queueprintQA.docx.stats)).conversionCount, conversions + 1, 'Removing and re-adding unchanged sources should reuse the registered PDF.');
    assert.equal(await picker.locator(`option[value="${main.id}"]`).count(), 1);
    await preserveSources(); assert.deepEqual(errors, []);
    Object.assign(report, { passed: true, conversionSkipped: false, docxPages: 2, refreshedPages: 3, chineseTableAndImageFixture: true,
      mixedImportAndNaturalOrder: true, nativeFolderAndFileDrop: true, docxPageRangesAndCopies: true, originalDocxNeverQueued: true, previewAndPaperLayout: true,
      unchangedCacheReused: true, changedSourceRefresh: true, sourceBytesPreserved: true, noOfficeLockFileImports: true,
      corruptedFileIsolated: true, sourceRemovedAndReimported: true, simulatedNativeRequests: captured.requests.length, pageErrors: errors });
    console.log(JSON.stringify(report));
  } catch (error) {
    report.failure = { name: error.name, message: error.message }; console.error(error); process.exitCode = 1;
    if (page) await page.screenshot({ path: path.join(output, 'failure.png'), scale: 'css' }).catch(() => {});
  } finally {
    await fs.writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    const owned = electron.process();
    await Promise.race([electron.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 10000))]);
    if (owned.exitCode === null) {
      const { spawn } = require('node:child_process');
      await new Promise(resolve => { const killer = spawn('taskkill.exe', ['/PID', String(owned.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); killer.once('error', resolve); killer.once('close', resolve); });
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

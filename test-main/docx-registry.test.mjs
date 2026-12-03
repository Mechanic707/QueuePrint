import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { FileRegistry } from '../src/main/files.mjs';
import { PrintQueue } from '../src/main/print-queue.mjs';
import { buildTree, buildPrintPlan } from '../src/core/index.mjs';

const inspect = async paths => ({ files: paths.map(file => ({ path: file, pages: 4, width: 827, height: 1169, canPrint: true })) });
async function withWorkspace(run) {
  const qa = path.resolve('.qa'), directory = path.join(qa, 'docx-registry-' + randomUUID());
  await fs.mkdir(path.join(directory, 'materials'), { recursive: true });
  await fs.mkdir(path.join(directory, 'cache'));
  try { await run(directory); }
  finally {
    const absolute = path.resolve(directory);
    if (!absolute.startsWith(qa + path.sep)) throw new Error('Invalid fixture cleanup path.');
    await fs.rm(absolute, { recursive: true, force: true });
  }
}

test('mixed DOCX import keeps source identity and folder order while inspecting and previewing its private PDF', async () => withWorkspace(async directory => {
  const source = path.join(directory, 'materials', '1_contract.docx'), pdf = path.join(directory, 'materials', '10_attachment.pdf');
  const lock = path.join(directory, 'materials', '~$contract.docx'), generated = path.join(directory, 'cache', 'prepared.pdf');
  await fs.writeFile(source, 'original Word document'); await fs.writeFile(pdf, 'original PDF'); await fs.writeFile(lock, 'Word lock file');
  const calls = []; let conversions = 0;
  const registry = new FileRegistry(async paths => { calls.push(paths); return inspect(paths); }, { prepareDocx: async entry => {
    conversions++; assert.equal(entry.path, source); await fs.writeFile(generated, '%PDF-prepared Word pages'); return { path: generated, engine: 'word' };
  } });
  const imported = await registry.importPaths([path.dirname(source)], { folders: true });
  assert.deepEqual(imported.files.map(file => file.name), ['1_contract.docx', '10_attachment.pdf']);
  assert.equal(imported.skipped, 1); assert.equal(conversions, 1);
  const docx = imported.files[0]; assert.equal(docx.kind, 'docx'); assert.equal(docx.path, source); assert.equal(docx.pages, 4);
  assert.equal(docx.relativePath, 'materials/1_contract.docx'); assert.equal(docx.conversionEngine, 'word');
  assert.equal('printPath' in docx, false); assert.equal(JSON.stringify(imported).includes(generated.replaceAll('\\', '\\\\')), false);
  assert.deepEqual(calls[0], [generated, pdf]);
  assert.equal((await registry.assertUnchanged(docx.id)).printPath, generated);
  const preview = await registry.bytes(docx.id); assert.equal(preview.kind, 'pdf'); assert.equal(preview.name, '1_contract.docx');
  assert.equal(Buffer.from(preview.bytes).toString(), '%PDF-prepared Word pages'); assert.equal(await fs.readFile(source, 'utf8'), 'original Word document');
  const repeated = await registry.importPaths([source]);
  assert.equal(conversions, 1); assert.equal(repeated.files[0].id, docx.id); assert.equal(repeated.files[0].relativePath, docx.relativePath);
  assert.equal(repeated.files[0].previewVersion, docx.previewVersion);
}));

test('one DOCX conversion failure remains an error row without aborting PDF, image or other Word imports', async () => withWorkspace(async directory => {
  const names = ['1_good.docx', '2_bad.docx', '3_scan.png', '4_original.pdf'];
  const originals = await Promise.all(names.map(async name => { const file = path.join(directory, 'materials', name); await fs.writeFile(file, name); return file; }));
  const registry = new FileRegistry(inspect, { prepareDocx: async entry => {
    if (entry.path === originals[1]) throw new Error('DOCX is corrupt or requires a password');
    const generated = path.join(directory, 'cache', 'good.pdf'); await fs.writeFile(generated, '%PDF-good'); return { path: generated, engine: 'wps' };
  } });
  const result = await registry.importPaths([path.join(directory, 'materials')], { folders: true });
  assert.deepEqual(result.files.map(file => file.name), names);
  assert.deepEqual(result.files.map(file => file.kind), ['docx', 'docx', 'image', 'pdf']);
  assert.equal(result.files[0].pages, 4); assert.match(result.files[1].error, /password/); assert.equal(result.files[1].pages, null);
  assert.equal(result.files[2].error, undefined); assert.equal(result.files[3].error, undefined);
  await assert.rejects(registry.bytes(result.files[1].id), /password/);
  const unavailable = new FileRegistry(inspect);
  const unavailableImport = await unavailable.importPaths([originals[0], originals[3]]);
  assert.match(unavailableImport.files[0].error, /DOCX/); assert.equal(unavailableImport.files[1].error, undefined);
}));

test('DOCX source edits invalidate preview and printing until re-import regenerates the PDF with the same source ID', async () => withWorkspace(async directory => {
  const source = path.join(directory, 'materials', 'contract.docx'); await fs.writeFile(source, 'Word v1');
  let conversions = 0;
  const registry = new FileRegistry(inspect, { prepareDocx: async () => {
    const generated = path.join(directory, 'cache', `version-${++conversions}.pdf`); await fs.writeFile(generated, '%PDF-' + conversions); return { path: generated };
  } });
  const { files: [first] } = await registry.importPaths([source]);
  const oldPath = (await registry.assertUnchanged(first.id)).printPath;
  await fs.writeFile(source, 'Word version two with added pages');
  await assert.rejects(registry.bytes(first.id), /文件已发生变化/);
  let prints = 0;
  const q = new PrintQueue({ registry, emit() {}, runNative: async () => { prints++; } });
  await assert.rejects(q.submit({ ready: true, printerName: 'synthetic', tasks: [{ settings: {}, segments: [{ fileId: first.id, pages: [1] }] }] }), /文件已发生变化/);
  assert.equal(prints, 0);
  const { files: [second] } = await registry.importPaths([source]);
  assert.equal(second.id, first.id); assert.equal(conversions, 2); assert.notEqual((await registry.assertUnchanged(second.id)).printPath, oldPath);
  assert.equal(Buffer.from((await registry.bytes(second.id)).bytes).toString(), '%PDF-2');
}));

test('missing or modified DOCX cache blocks access and an explicit re-import recreates it', async () => withWorkspace(async directory => {
  const source = path.join(directory, 'materials', 'contract.docx'); await fs.writeFile(source, 'Word source');
  let conversions = 0;
  const registry = new FileRegistry(inspect, { prepareDocx: async () => {
    const generated = path.join(directory, 'cache', `cache-${++conversions}.pdf`); await fs.writeFile(generated, '%PDF-prepared'); return { path: generated };
  } });
  const { files: [file] } = await registry.importPaths([source]);
  await fs.writeFile((await registry.assertUnchanged(file.id)).printPath, 'modified cached pages');
  await assert.rejects(registry.bytes(file.id), /缓存已变化/);
  const regenerated = await registry.importPaths([source]); assert.equal(conversions, 2);
  assert.notEqual(regenerated.files[0].previewVersion, file.previewVersion, 'A regenerated PDF must invalidate an already loaded preview.');
  const secondPath = (await registry.assertUnchanged(file.id)).printPath; await fs.unlink(secondPath);
  await assert.rejects(registry.assertUnchanged(file.id), /缓存已变化/);
  await registry.importPaths([source]); assert.equal(conversions, 3);
  assert.equal(await fs.readFile(source, 'utf8'), 'Word source');
}));

test('DOCX changes while conversion is running are rejected instead of caching inconsistent pages', async () => withWorkspace(async directory => {
  const source = path.join(directory, 'materials', 'contract.docx'), generated = path.join(directory, 'cache', 'converted.pdf'); await fs.writeFile(source, 'Word original');
  const registry = new FileRegistry(inspect, { prepareDocx: async () => {
    await fs.writeFile(generated, '%PDF-converted'); await fs.writeFile(source, 'Word changed by an external editor during conversion'); return { path: generated };
  } });
  const { files: [file] } = await registry.importPaths([source]);
  assert.match(file.error, /转换期间发生变化/); assert.equal(file.pages, null);
  await assert.rejects(registry.bytes(file.id), /发生变化/);
}));

test('DOCX planning supports real page ranges and copies, and native submissions use only the registered PDF artifact', async () => withWorkspace(async directory => {
  const source = path.join(directory, 'materials', '1_contract.DOCX'), pdf = path.join(directory, 'materials', '2_attachment.pdf'), generated = path.join(directory, 'cache', 'converted.pdf');
  await fs.writeFile(source, 'Word source'); await fs.writeFile(pdf, '%PDF-source');
  const registry = new FileRegistry(async paths => ({ files: paths.map(file => ({ path: file, pages: file === generated ? 4 : 1 })) }), { prepareDocx: async () => {
    await fs.writeFile(generated, '%PDF-converted'); return { path: generated };
  } });
  const imported = await registry.importPaths([path.dirname(source)], { folders: true });
  const docx = imported.files[0], tree = buildTree(imported.files);
  const plan = buildPrintPlan(tree, { quantity: 2, globalSettings: { duplex: 'long' }, fileOverrides: { [docx.id]: { pageRanges: '2-3', copies: 2 } } });
  assert.equal(plan.ready, true); assert.equal(plan.units.length, 6); assert.equal(plan.summary.pageCount, 10);
  assert.deepEqual(plan.units.filter(unit => unit.fileId === docx.id).map(unit => unit.pages), [[2, 3], [2, 3], [2, 3], [2, 3]]);
  assert.equal(plan.units[0].kind, 'docx'); assert.equal(plan.units[0].path, source);
  const inferred = buildTree([{ id: 'inferred', name: 'Document.docx', pages: 3 }]); assert.equal(inferred.files.inferred.kind, 'docx');
  const requests = [], events = [];
  const queue = new PrintQueue({ registry, emit: event => events.push(event), runNative: async request => { requests.push(request); return { jobs: [] }; } });
  // Renderer paths never override the original registration or prepared PDF.
  for (const task of plan.tasks) for (const segment of task.segments) segment.path = path.join(directory, 'untrusted.docx');
  await queue.submit({ ...plan, printerName: 'synthetic' }); await queue.done;
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.deepEqual(request.documents.filter(document => document.fileId === docx.id).map(document => document.path), [generated, generated]);
    assert.equal(request.documents.at(-1).path, pdf);
    assert.equal(request.documents.some(document => /\.docx$/i.test(document.path)), false);
  }
  assert.equal(events.at(-1).submittedFiles, 2); assert.equal(events.at(-1).status, 'submitted');
  assert.equal(registry.get(docx.id).path, source); assert.equal('printPath' in registry.get(docx.id), false);
  assert.equal(await fs.readFile(source, 'utf8'), 'Word source');
}));

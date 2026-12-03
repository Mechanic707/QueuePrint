import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DocxWorkspace } from '../src/main/docx-workspace.mjs';

async function setup(t, runNative) {
  const qa = path.resolve('.qa'), root = path.join(qa, 'docx-workspace-' + randomUUID());
  await fs.mkdir(root, { recursive: true });
  const input = path.join(root, '测试.docx'); await fs.writeFile(input, 'generated DOCX bytes');
  const stat = await fs.stat(input), entry = { path: input, size: stat.size, modified: stat.mtimeMs };
  const workspace = new DocxWorkspace({ temporaryDirectory: root, runNative });
  t.after(async () => {
    await workspace.dispose();
    assert.equal(path.dirname(path.resolve(root)), qa);
    await fs.rm(root, { recursive: true, force: true });
  });
  return { workspace, entry, root, input };
}

test('DOCX export opens a private copy, serializes Office work and cleans only its cache', async t => {
  let active = 0, maximum = 0;
  const { workspace, entry, root, input } = await setup(t, async request => {
    maximum = Math.max(maximum, ++active);
    assert.equal(request.command, 'convert-docx');
    assert.notEqual(request.paths[0], input);
    assert.equal(path.dirname(request.paths[0]), path.dirname(request.outputPath));
    assert.deepEqual(await fs.readFile(request.paths[0]), await fs.readFile(input));
    await fs.writeFile(request.outputPath, '%PDF-generated output');
    active--; return { engine: 'test' };
  });
  const [first, second] = await Promise.all([workspace.prepare(entry), workspace.prepare(entry)]);
  assert.notEqual(first.path, second.path); assert.equal(first.engine, 'test');
  assert.equal(maximum, 1); assert.equal(workspace.stats.conversionCount, 2);
  assert.deepEqual((await fs.readdir(path.dirname(first.path))).sort(), [path.basename(first.path), path.basename(second.path)].sort());
  await workspace.dispose();
  assert.deepEqual(await fs.readdir(root), ['测试.docx']);
  assert.equal(await fs.readFile(input, 'utf8'), 'generated DOCX bytes');
});

test('conversion failure or invalid PDF never poisons a later DOCX export', async t => {
  let attempts = 0;
  const { workspace, entry } = await setup(t, async request => {
    attempts++;
    if (attempts === 1) throw new Error('Word unavailable');
    await fs.writeFile(request.outputPath, attempts === 2 ? 'not a PDF' : '%PDF-valid later export');
  });
  await assert.rejects(workspace.prepare(entry), /Word unavailable/);
  await assert.rejects(workspace.prepare(entry), /有效 PDF/);
  const result = await workspace.prepare(entry);
  assert.equal(workspace.stats.attemptCount, 3); assert.equal(workspace.stats.conversionCount, 1);
  assert.deepEqual(await fs.readdir(path.dirname(result.path)), [path.basename(result.path)]);
});

test('a source changed during conversion cannot be accepted as its old version', async t => {
  let input;
  const fixture = await setup(t, async request => {
    await fs.writeFile(request.outputPath, '%PDF-output');
    await fs.writeFile(input, 'generated modified DOCX content with a different size');
  });
  input = fixture.input;
  await assert.rejects(fixture.workspace.prepare(fixture.entry), /转换时发生变化/);
  assert.equal(fixture.workspace.stats.conversionCount, 0);
  assert.deepEqual(await fs.readdir(fixture.workspace.directory), []);
});

test('closing waits for the active export and cancels queued Office conversions', async t => {
  let release, started;
  const gate = new Promise(resolve => { release = resolve; });
  const begin = new Promise(resolve => { started = resolve; });
  let calls = 0;
  const { workspace, entry, input } = await setup(t, async request => {
    calls++; started(); await gate;
    await fs.writeFile(request.outputPath, '%PDF-output');
  });
  const first = workspace.prepare(entry), second = workspace.prepare(entry);
  await begin;
  const rejected = assert.rejects(second, /停止/), disposal = workspace.dispose();
  release(); await Promise.all([first, rejected, disposal]);
  assert.equal(calls, 1); await fs.access(input);
  await assert.rejects(workspace.prepare(entry), /停止/);
});

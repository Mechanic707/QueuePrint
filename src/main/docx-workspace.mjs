import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** Session-owned local PDF exports. Source paths are never used as output paths. */
export class DocxWorkspace {
  constructor({ runNative, temporaryDirectory }) {
    this.runNative = runNative;
    this.parent = path.resolve(temporaryDirectory);
    this.directory = null;
    this.pending = Promise.resolve();
    this.closed = false;
    this.attemptCount = 0;
    this.conversionCount = 0;
  }

  get stats() { return { attemptCount: this.attemptCount, conversionCount: this.conversionCount }; }

  prepare(entry) {
    if (this.closed) return Promise.reject(new Error('文档转换已停止。'));
    // Office automation is deliberately serial, including simultaneous imports.
    const operation = this.pending.catch(() => {}).then(() => this.convert(entry));
    this.pending = operation.catch(() => {});
    return operation;
  }

  async convert(entry) {
    if (this.closed) throw new Error('文档转换已停止。');
    if (!path.isAbsolute(entry.path) || path.extname(entry.path).toLowerCase() !== '.docx') throw new Error('请选择有效的 DOCX 文件。');
    const before = await fs.stat(entry.path);
    if (before.size !== entry.size || Math.abs(before.mtimeMs - entry.modified) > 1) throw new Error('文件已发生变化，请重新导入。');
    if (!this.directory) this.directory = await fs.mkdtemp(path.join(this.parent, 'QueuePrint-docx-'));
    const outputPath = path.join(this.directory, randomUUID() + '.pdf');
    const inputPath = outputPath.slice(0, -4) + '.docx';
    this.attemptCount++;
    try {
      // Office only opens our private copy, including any temporary lock files.
      await fs.copyFile(entry.path, inputPath, constants.COPYFILE_EXCL);
      const result = await this.runNative({ command: 'convert-docx', paths: [inputPath], outputPath }, { timeout: 180_000 });
      const after = await fs.stat(entry.path);
      if (after.size !== before.size || Math.abs(after.mtimeMs - before.mtimeMs) > 1) throw new Error('DOCX 在转换时发生变化，请重新导入。');
      const handle = await fs.open(outputPath, 'r');
      try {
        const header = Buffer.alloc(5);
        const { bytesRead } = await handle.read(header, 0, 5, 0);
        if (bytesRead !== 5 || header.toString('ascii') !== '%PDF-') throw new Error('DOCX 转换未生成有效 PDF，请检查 LibreOffice 后重新导入。');
      } finally { await handle.close(); }
      this.conversionCount++;
      return { path: outputPath, engine: result?.engine || 'office' };
    } catch (error) {
      await fs.unlink(outputPath).catch(() => {});
      throw error;
    } finally { await fs.unlink(inputPath).catch(() => {}); }
  }

  async dispose() {
    this.closed = true;
    await this.pending;
    if (!this.directory) return;
    const target = path.resolve(this.directory);
    if (path.dirname(target).toLowerCase() !== this.parent.toLowerCase() || !path.basename(target).startsWith('QueuePrint-docx-')) throw new Error('Invalid document cache directory.');
    await fs.rm(target, { recursive: true, force: true, maxRetries: 2 });
    this.directory = null;
  }
}

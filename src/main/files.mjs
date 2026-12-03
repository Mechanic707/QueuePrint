import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const supported = new Set(['.pdf', '.docx', '.jpg', '.jpeg', '.png']);
const natural = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const sameVersion = (stat, version) => stat.size === version.size && Math.abs(stat.mtimeMs - version.modified) <= 1;
const errorText = error => typeof error === 'string' ? error : error?.message || '无法读取文件';

export class FileRegistry {
  #prepared = new Map();
  constructor(inspect, { prepareDocx } = {}) {
    this.inspect = inspect; this.prepareDocx = prepareDocx;
    this.files = new Map(); this.byPath = new Map(); this.rootLabels = new Map();
  }

  async prepare(entry, id) {
    if (path.extname(entry.path).toLowerCase() !== '.docx') return { entry, id, inspectPath: entry.path };
    const cached = this.#prepared.get(id);
    if (cached && cached.sourceSize === entry.size && Math.abs(cached.sourceModified - entry.modified) <= 1) {
      try {
        if (sameVersion(await fs.stat(cached.path), cached)) return { entry, id, inspectPath: cached.path, artifact: cached };
      } catch { /* Re-import regenerates a missing or replaced private cache. */ }
    }
    this.#prepared.delete(id);
    try {
      if (!this.prepareDocx) throw new Error('DOCX 转换组件不可用，请重新打开新版序印后导入。');
      const converted = await this.prepareDocx({ ...entry });
      if (typeof converted?.path !== 'string' || !path.isAbsolute(converted.path) || path.extname(converted.path).toLowerCase() !== '.pdf') {
        throw new Error('DOCX 转换未生成有效的 PDF，请重新导入。');
      }
      const source = await fs.stat(entry.path);
      if (!sameVersion(source, entry)) throw new Error('DOCX 在转换期间发生变化，请重新导入。');
      const stat = await fs.stat(converted.path);
      if (!stat.isFile() || stat.size <= 0) throw new Error('DOCX 转换生成的 PDF 为空，请重新导入。');
      const artifact = { path: converted.path, size: stat.size, modified: stat.mtimeMs,
        sourceSize: entry.size, sourceModified: entry.modified, engine: converted.engine, version: randomUUID() };
      return { entry, id, inspectPath: artifact.path, artifact };
    } catch (error) { return { entry, id, error: errorText(error) }; }
  }

  labelForRoot(absolute) {
    const key = absolute.toLowerCase();
    if (this.rootLabels.has(key)) return this.rootLabels.get(key);
    const base = path.basename(absolute) || path.parse(absolute).root.replace(/[:\\/]/g, '') || '文件夹';
    const occupied = new Set([...this.rootLabels.values()].map((label) => label.toLowerCase()));
    let label = base, count = 2;
    while (occupied.has(label.toLowerCase())) label = `${base} (${count++})`;
    this.rootLabels.set(key, label); return label;
  }

  async importPaths(paths, { folders = false } = {}) {
    const entries = [], warnings = [];
    let skipped = 0;
    const visit = async (absolute, relative) => {
      let stat;
      try { stat = await fs.lstat(absolute); } catch (error) { warnings.push(`${relative}：${error.message}`); return; }
      if (stat.isSymbolicLink()) return;
      if (stat.isDirectory()) {
        let children;
        try { children = await fs.readdir(absolute, { withFileTypes: true }); }
        catch (error) { warnings.push(`${relative}：${error.message}`); return; }
        children.sort((a, b) => natural.compare(a.name, b.name));
        for (const child of children) await visit(path.join(absolute, child.name), `${relative}/${child.name}`);
      } else if (stat.isFile() && supported.has(path.extname(absolute).toLowerCase()) &&
        !(path.extname(absolute).toLowerCase() === '.docx' && path.basename(absolute).startsWith('~$'))) {
        entries.push({ path: path.resolve(absolute), relativePath: relative.replaceAll('\\', '/'), size: stat.size, modified: stat.mtimeMs });
      } else if (stat.isFile()) skipped++;
    };
    for (const input of paths) {
      const absolute = path.resolve(input);
      await visit(absolute, folders ? this.labelForRoot(absolute) : `添加的文件/${path.basename(absolute)}`);
    }
    const unique = [...new Map(entries.map((entry) => [entry.path.toLowerCase(), entry])).values()];
    const result = [];
    for (let index = 0; index < unique.length; index += 40) {
      const batch = unique.slice(index, index + 40);
      const prepared = [];
      for (const entry of batch) {
        const id = this.byPath.get(entry.path.toLowerCase()) || randomUUID();
        prepared.push(await this.prepare(entry, id));
      }
      const paths = prepared.filter(item => !item.error).map(item => item.inspectPath);
      const response = paths.length ? await this.inspect(paths) : [];
      const metadata = Array.isArray(response) ? response : response?.files || response?.items || [];
      for (const { entry, id, inspectPath, artifact, error: preparationError } of prepared) {
        const info = preparationError ? {} : metadata.find((item) => item.path?.toLowerCase() === inspectPath?.toLowerCase()) || {};
        const error = preparationError || (info.error ? errorText(info.error)
          : info.canPrint === false ? 'PDF 设置了打印限制，请使用允许打印的版本。' : undefined);
        const previous = this.files.get(id);
        const extension = path.extname(entry.path).toLowerCase();
        const descriptor = {
          ...entry, id, name: path.basename(entry.path), kind: extension === '.docx' ? 'docx' : extension === '.pdf' ? 'pdf' : 'image',
          ...(!folders && previous ? { relativePath: previous.relativePath } : {}),
          pages: Number.isInteger(info.pages) ? info.pages : Number.isInteger(info.pageCount) ? info.pageCount : null,
          width: info.width, height: info.height,
          ...(artifact ? { previewVersion: artifact.version } : {}),
          ...(artifact?.engine ? { conversionEngine: artifact.engine } : {}),
          ...(error ? { error } : {}),
        };
        if (!descriptor.pages && !descriptor.error) descriptor.error = '无法读取页数，文件可能已损坏或需要密码。';
        if (artifact && !descriptor.error) this.#prepared.set(id, artifact);
        else this.#prepared.delete(id);
        this.files.set(id, descriptor); this.byPath.set(entry.path.toLowerCase(), id); result.push(descriptor);
      }
    }
    return { files: result, warnings, skipped };
  }

  async importDroppedPaths(paths) {
    const directories = [], looseFiles = [], warnings = [];
    const unique = [...new Map(paths.map((value) => {
      if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('请拖入有效的本地文件夹或文件。');
      const absolute = path.resolve(value);
      return [absolute.toLowerCase(), absolute];
    })).values()];
    for (const absolute of unique) {
      try {
        const stat = await fs.lstat(absolute);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) directories.push(absolute);
        else if (stat.isFile()) looseFiles.push(absolute);
      } catch (error) { warnings.push(`${path.basename(absolute)}：${error.message}`); }
    }
    const isInside = (parent, child) => {
      const relative = path.relative(parent.toLowerCase(), child.toLowerCase());
      return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    };
    const roots = directories.filter((directory) => !directories.some((other) => other !== directory && isInside(other, directory)));
    const leaves = looseFiles.filter((file) => !roots.some((directory) => isInside(directory, file)));
    const folderResult = roots.length ? await this.importPaths(roots, { folders: true }) : { files: [], warnings: [], skipped: 0 };
    const fileResult = leaves.length ? await this.importPaths(leaves) : { files: [], warnings: [], skipped: 0 };
    return {
      files: [...new Map([...folderResult.files, ...fileResult.files].map((file) => [file.id, file])).values()],
      warnings: [...warnings, ...folderResult.warnings, ...fileResult.warnings],
      skipped: folderResult.skipped + fileResult.skipped,
    };
  }

  get(id) {
    const file = this.files.get(String(id));
    if (!file) throw new Error('文件不在当前导入清单内，请重新导入。');
    return file;
  }

  async assertUnchanged(id) {
    const file = this.get(id), stat = await fs.stat(file.path);
    if (!sameVersion(stat, file)) {
      throw new Error(`文件已发生变化，请重新导入后再打印：${file.name}`);
    }
    if (file.kind === 'docx') {
      const artifact = this.#prepared.get(file.id);
      if (!artifact || file.error) throw new Error(file.error || `DOCX 预览缓存不可用，请重新导入：${file.name}`);
      let current;
      try { current = await fs.stat(artifact.path); } catch { /* Report the same actionable error for a missing cache. */ }
      if (!current || !sameVersion(current, artifact)) throw new Error(`DOCX 预览缓存已变化，请重新导入：${file.name}`);
      return { ...file, printPath: artifact.path };
    }
    return file;
  }

  async bytes(id) {
    const file = await this.assertUnchanged(id);
    const bytes = await fs.readFile(file.printPath || file.path);
    return { bytes: new Uint8Array(bytes), kind: file.kind === 'docx' ? 'pdf' : file.kind, name: file.name };
  }
}

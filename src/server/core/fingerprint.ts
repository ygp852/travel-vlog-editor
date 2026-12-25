import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const VIDEO_EXTS = new Set(['.mp4', '.mov']);

export interface ScannedVideoFile {
  absPath: string;
  relPath: string;
  filename: string;
  fileSize: number;
  mtimeIso: string;
  companionLrfAbsPath: string | null;
}

/**
 * Compute fast, collision-resistant content fingerprint:
 * fileSize + durationMs + first 64KB + last 64KB SHA-256 (RULE-01 / RULE-02).
 * Strictly read-only! Never mutates source files.
 */
export function computeFileFingerprint(absPath: string, durationMs: number): string {
  const stat = fs.statSync(absPath);
  const size = stat.size;
  const chunkSize = 65536;
  const fd = fs.openSync(absPath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    hash.update(`size:${size}|dur:${Math.round(durationMs / 100)}|`);
    const headBuf = Buffer.alloc(Math.min(chunkSize, size));
    if (headBuf.length > 0) {
      fs.readSync(fd, headBuf, 0, headBuf.length, 0);
      hash.update(headBuf);
    }
    if (size > chunkSize) {
      const tailLen = Math.min(chunkSize, size - chunkSize);
      const tailBuf = Buffer.alloc(tailLen);
      fs.readSync(fd, tailBuf, 0, tailLen, size - tailLen);
      hash.update(tailBuf);
    }
    return hash.digest('hex').slice(0, 32);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Recursively scan a directory for .mp4/.mov files (case-insensitive)
 * and locate same-directory same-basename .lrf/.LRF companion files.
 */
export function scanSourceDirectory(rootPath: string): ScannedVideoFile[] {
  const absRoot = path.resolve(rootPath);
  if (!fs.existsSync(absRoot)) {
    throw new Error(`源目录不存在：${absRoot}`);
  }
  const results: ScannedVideoFile[] = [];

  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    // Map lowercase basename -> LRF abs path inside current directory
    const lrfMap = new Map<string, string>();
    for (const e of entries) {
      if (e.isFile() && path.extname(e.name).toLowerCase() === '.lrf') {
        const base = path.basename(e.name, path.extname(e.name)).toLowerCase();
        lrfMap.set(base, path.join(dir, e.name));
      }
    }

    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!VIDEO_EXTS.has(ext)) continue;
        const stat = fs.statSync(full);
        const base = path.basename(e.name, ext).toLowerCase();
        results.push({
          absPath: full,
          relPath: path.relative(absRoot, full).split(path.sep).join('/'),
          filename: e.name,
          fileSize: stat.size,
          mtimeIso: stat.mtime.toISOString(),
          companionLrfAbsPath: lrfMap.get(base) ?? null,
        });
      }
    }
  };

  walk(absRoot);
  return results;
}

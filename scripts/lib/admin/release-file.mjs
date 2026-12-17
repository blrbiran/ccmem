import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

/** Read at most `limit` bytes from one regular unlinked leaf; pathname stability is not guaranteed. */
export function readRegularBytes(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1) throw new Error('unsupported leaf');
    if (before.size > limit) throw Object.assign(new Error('size limit'), { code: 'EFBIG' });
    const bytes = Buffer.alloc(before.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const n = readSync(fd, bytes, total, bytes.length - total, null);
      if (n === 0) break;
      total += n;
    }
    const after = fstatSync(fd);
    if (total !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('leaf changed');
    return bytes.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

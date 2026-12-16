/** 사용자가 고른 파일이나 폴더에서 가져올 메일함을 찾는다. 아무것도 바꾸지 않는다. */
import { open, readdir, stat } from 'node:fs/promises';
import { basename, extname, join, relative, sep } from 'node:path';
import iconv from 'iconv-lite';

export interface Source {
  /** mbox는 파일, eml은 .eml이 직접 든 폴더 */
  path: string;
  kind: 'mbox' | 'eml';
  /** 저장할 때 쓸 메일함 이름 */
  mailbox: string;
  account: string;
  bytes: number;
}

/** Thunderbird는 비ASCII 메일함 이름을 IMAP의 수정 UTF-7로 적는다. */
export const mailboxName = (segments: string[]): string =>
  segments
    .map((s) => s.replace(/\.(sbd|mbox)$/i, ''))
    .map((s) => (/^[\x20-\x7e]*&[A-Za-z0-9+,]*-/.test(s) ? iconv.decode(Buffer.from(s, 'latin1'), 'utf-7-imap') : s))
    .join('/');

async function looksLikeMbox(path: string): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(64), 0, 64, 0);
    return /^(\xef\xbb\xbf)?\s*From /.test(buffer.toString('latin1', 0, bytesRead));
  } finally {
    await file.close();
  }
}

export async function scanPath(path: string): Promise<Source[]> {
  const info = await stat(path);
  if (info.isFile()) {
    if (extname(path).toLowerCase() === '.eml') return [{ path: join(path, '..'), kind: 'eml', mailbox: basename(join(path, '..')), account: '', bytes: info.size }];
    return (await looksLikeMbox(path)) ? [{ path, kind: 'mbox', mailbox: mailboxName([basename(path)]), account: '', bytes: info.size }] : [];
  }

  const found: Source[] = [];
  const folders = new Map<string, number>();
  for (const entry of await readdir(path, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const bytes = (await stat(file)).size;
    if (extname(entry.name).toLowerCase() === '.eml') folders.set(entry.parentPath, (folders.get(entry.parentPath) ?? 0) + bytes);
    else if (bytes && (await looksLikeMbox(file))) {
      found.push({ path: file, kind: 'mbox', mailbox: mailboxName(relative(path, file).split(sep)), account: '', bytes });
    }
  }
  for (const [folder, bytes] of folders) {
    const segments = relative(path, folder).split(sep).filter(Boolean);
    found.push({ path: folder, kind: 'eml', mailbox: segments.length ? mailboxName(segments) : basename(folder), account: '', bytes });
  }
  return found.sort((a, b) => b.bytes - a.bytes);
}

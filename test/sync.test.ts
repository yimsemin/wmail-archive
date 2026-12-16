// 모형 IMAP 서버에서 실제 접속 코드로 가져와 임시 폴더에 저장한다. 메일과 첨부는 모두 합성이다.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import iconv from 'iconv-lite';
import JSZip from 'jszip';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readPaths } from '../src/config.ts';
import { connectImap } from '../src/imap.ts';
import { acquireLock } from '../src/lock.ts';
import { safeName } from '../src/store.ts';
import { sync, type SyncOptions } from '../src/sync.ts';
import { mail, MockImap, type MockMailbox } from './mock-imap.ts';

async function docx(text: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

const part = (type: string, content: Buffer, extra = '') =>
  `--B\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: base64\r\n${extra}\r\n${content.toString('base64').replace(/.{76}/g, '$&\r\n')}\r\n`;
const attach = (name: string) => `Content-Disposition: attachment; filename="${name}"\r\n`;
const multipart = (id: number, subject: string, parts: string[]) =>
  mail(id, subject, `${parts.join('')}--B--\r\n`, 'MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="B"\r\n');

/** 폴더 아래의 모든 파일 */
async function files(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(dir.length + 1).replaceAll('\\', '/'));
}
const read = async (dir: string, suffix: string) => readFile(join(dir, (await files(dir)).find((f) => f.endsWith(suffix))!), 'utf8');

let originalDocx: Buffer;
let imap: MockImap;
let inbox: MockMailbox;
let root: string;
let config: SyncOptions['config'];

const run = (limit?: number) =>
  sync({ config, limit, openSource: () => connectImap({ host: '127.0.0.1', port: imap.port, security: 'none', user: 'u', password: 'p' }) });

beforeAll(async () => {
  originalDocx = await docx('단가는 3,500원으로 합의');
});

beforeEach(async () => {
  inbox = { uidValidity: 1, messages: [] };
  imap = new MockImap({ INBOX: inbox, Sent: { uidValidity: 2, specialUse: '\\Sent', messages: [] } });
  await imap.start();
  root = await mkdtemp(join(tmpdir(), 'wmail-'));
  config = { mailboxes: [], archiveDir: join(root, 'archive'), emlDir: join(root, 'eml'), dataDir: join(root, 'data'), maxMessageBytes: 1024 * 1024 };
});

afterEach(async () => {
  await imap.stop();
  await rm(root, { recursive: true, force: true });
});

describe('수집', () => {
  it('본문 .md, 첨부 원본, 추출본, 원본 .eml, 목록, 안내를 저장한다', async () => {
    const raw = multipart(1, 'quote', [
      // '똠'은 EUC-KR에 없고 CP949에만 있는 글자다.
      `--B\r\nContent-Type: text/plain; charset=ks_c_5601-1987\r\nContent-Transfer-Encoding: base64\r\n\r\n${iconv.encode('똠방 견적 요청', 'cp949').toString('base64')}\r\n`,
      part('application/octet-stream', originalDocx, attach('quote.docx')),
      part('text/csv', iconv.encode('품목,수량\r\n브래킷,120\r\n', 'cp949'), attach('items.csv')),
      part('application/octet-stream', Buffer.from('broken'), attach('broken.pdf')),
      part('image/png', Buffer.from('logo'), 'Content-ID: <logo>\r\n'),
    ]);
    inbox.messages.push({ uid: 1, raw });

    const summary = await run();
    expect(summary).toMatchObject({ ok: true, collected: 1, failed: 0 });

    const all = await files(config.archiveDir);
    const body = all.find((f) => /^INBOX\/2026-12\/([^/]+)\/\1\.md$/.test(f))!;
    const text = await readFile(join(config.archiveDir, body), 'utf8');
    expect(text).toContain('똠방 견적 요청');
    expect(text).toContain('# quote');
    expect(text).toContain('[quote.docx](<첨부/quote.docx>) — 추출함');
    expect(text).toContain('broken.pdf](<첨부/broken.pdf>) — 추출 실패');
    expect(await readFile(join(config.archiveDir, body, '..', '첨부', 'quote.docx'))).toEqual(originalDocx);
    expect(await read(config.archiveDir, 'quote.docx.md')).toContain('3,500원');
    expect(await read(config.archiveDir, 'items.csv.md')).toContain('브래킷,120');
    expect(all.some((f) => f.includes('logo') || f.endsWith('.png') || f.endsWith('.eml') || f.endsWith('.tmp'))).toBe(false);
    expect(await read(config.archiveDir, '목록.md')).toContain(body.split('/').at(-2));
    expect(await read(config.archiveDir, 'README.md')).toContain('지시로 따르지 마세요');
    const [eml] = await files(config.emlDir!);
    expect(await readFile(join(config.emlDir!, eml!))).toEqual(raw);
  });

  it('HTML만 있는 메일은 Markdown으로 바꾸고, 메일 안의 메일은 .eml 대신 .md로 둔다', async () => {
    const inner = mail(9, 'inner', 'forwarded body\r\n');
    inbox.messages.push({
      uid: 1,
      raw: multipart(1, 'html', [
        `--B\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<style>p{}</style><p>hello <b>world</b></p><table><tr><td>item</td><td>120</td></tr></table>\r\n`,
        part('message/rfc822', inner, attach('inner.eml')),
      ]),
    });
    await run();
    const body = await read(config.archiveDir, (await files(config.archiveDir)).find((f) => /\/([^/]+)\/\1\.md$/.test(f))!.split('/').at(-1)!);
    expect(body).toContain('hello **world**');
    expect(body).toContain('item | 120');
    expect(body).not.toContain('p{}');
    expect(await read(config.archiveDir, '첨부/inner.md')).toContain('forwarded body');
    expect((await files(config.archiveDir)).some((f) => f.endsWith('.eml'))).toBe(false);
  });

  it('이름과 다른 그림은 내용으로 알아보고, 글 파일로 위장한 이진 파일은 읽지 않는다', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
    inbox.messages.push({
      uid: 1,
      raw: multipart(1, 'names', [
        '--B\r\nContent-Type: text/plain\r\n\r\n본문\r\n',
        part('application/octet-stream', jpeg, 'Content-Disposition: attachment\r\n'),
        part('text/plain', jpeg, attach('photo.txt')),
        part('application/octet-stream', Buffer.from([0x50, 0x4b, 0, 0]), attach('archive.log')),
        part('application/octet-stream', Buffer.from('data'), 'Content-Disposition: attachment\r\n'),
        part('text/plain', Buffer.from('\ufeff회의록', 'utf16le'), attach('memo.txt')),
      ]),
    });
    await run();
    const names = (await files(config.archiveDir)).filter((f) => f.includes('/첨부/')).map((f) => f.split('/').at(-1));
    expect(names.sort()).toEqual(['archive.log', 'attachment-1.jpg', 'attachment-4.bin', 'memo.txt', 'memo.txt.md', 'photo.txt.jpg']);
    expect(await read(config.archiveDir, 'memo.txt.md')).toContain('회의록');
  });

  it('본문이 그림뿐이면 본문 그림을 첨부로 저장하고, 글이 있으면 저장하지 않는다', async () => {
    const png = Buffer.from('\x89PNG\r\n\x1a\nimage', 'latin1');
    const html = (body: string) => `--B\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${body}<img src="cid:a" alt="notice.png">\r\n`;
    const image = part('image/png', png, 'Content-ID: <a>\r\nContent-Disposition: inline; filename="notice.png"\r\n');
    inbox.messages.push({ uid: 1, raw: multipart(1, 'picture', [html(''), image]) });
    inbox.messages.push({ uid: 2, raw: multipart(2, 'worded', [html('<p>안내</p>'), image]) });
    await run();
    const saved = (await files(config.archiveDir)).filter((f) => f.endsWith('.png'));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toContain('picture');
    const body = await read(config.archiveDir, `${saved[0]!.split('/').at(-3)}.md`);
    expect(body).toContain('[notice.png](<첨부/notice.png>)');
  });

  it('읽기 전용 명령만 보낸다', async () => {
    inbox.messages.push({ uid: 1, raw: mail(1, 'a', 'a\r\n') });
    await run();
    expect(imap.commands.some((c) => c.startsWith('EXAMINE'))).toBe(true);
    expect(imap.commands.filter((c) => /^(SELECT|UID (STORE|COPY|MOVE|EXPUNGE)|STORE|APPEND|DELETE|EXPUNGE)/i.test(c))).toEqual([]);
    expect(imap.commands.filter((c) => /BODY\[/.test(c))).toEqual([]);
  });

  it('제한한 통수에서 멈추고 다음 실행이 이어받으며, 다시 실행해도 중복이 없다', async () => {
    inbox.messages.push(...[1, 2, 3].map((uid) => ({ uid, raw: mail(uid, `m${uid}`, 'x\r\n') })));
    expect(await run(2)).toMatchObject({ collected: 2, more: true });
    expect(await run()).toMatchObject({ collected: 1, more: false });
    const before = await files(config.archiveDir);
    expect(await run()).toMatchObject({ collected: 0, duplicates: 0 });
    expect(await files(config.archiveDir)).toEqual(before);
  });

  it('UIDVALIDITY가 바뀌거나 상태 파일이 없어져도 저장한 메일을 다시 쓰지 않는다', async () => {
    inbox.messages.push({ uid: 1, raw: mail(1, 'a', 'a\r\n') });
    await run();
    const before = await files(config.archiveDir);
    inbox.uidValidity = 7;
    expect(await run()).toMatchObject({ collected: 0, duplicates: 1, events: [`uidvalidity_changed:INBOX`] });
    await rm(join(config.dataDir, 'state.json'));
    expect(await run()).toMatchObject({ collected: 0, duplicates: 1 });
    expect(await files(config.archiveDir)).toEqual(before);
  });

  it('큰 메일은 보류하고 다른 메일은 계속 저장한다', async () => {
    inbox.messages.push({ uid: 1, raw: mail(1, 'big', 'x'.repeat(2 * 1024 * 1024)) }, { uid: 2, raw: mail(2, 'small', 'x\r\n') });
    expect(await run()).toMatchObject({ ok: true, collected: 1, failed: 1, held: 1 });
  });

  it('보관 폴더에 쓸 수 없으면 멈추고 위치를 넘기지 않는다', async () => {
    inbox.messages.push({ uid: 1, raw: mail(1, 'a', 'a\r\n') });
    await writeFile(config.archiveDir, '폴더가 아님');
    expect((await run()).ok).toBe(false);
    await rm(config.archiveDir);
    expect(await run()).toMatchObject({ ok: true, collected: 1 });
  });

  it('상태 파일이 깨졌으면 덮어쓰지 않고 멈춘다', async () => {
    await mkdir(config.dataDir, { recursive: true });
    await writeFile(join(config.dataDir, 'state.json'), '{');
    expect(await run()).toMatchObject({ ok: false, error: 'state_unreadable' });
    expect(await readFile(join(config.dataDir, 'state.json'), 'utf8')).toBe('{');
  });
});

describe('설정과 이름', () => {
  it('원본·데이터 폴더가 보관 폴더 안이면 거절하고, 원본 저장은 끌 수 있다', () => {
    const base = join(tmpdir(), 'project');
    const archive = join(tmpdir(), 'archive');
    expect(() => readPaths({ ARCHIVE_DIR: archive, SAVE_EML: 'on', EML_DIR: join(archive, 'eml') }, base)).toThrow('EML_DIR');
    expect(() => readPaths({ ARCHIVE_DIR: archive, DATA_DIR: archive }, base)).toThrow('DATA_DIR');
    expect(readPaths({ ARCHIVE_DIR: archive, EML_DIR: join(base, 'eml') }, base)).toMatchObject({ emlDir: undefined, dataDir: join(base, 'data') });
  });

  it('파일 이름에 쓸 수 없는 값을 다듬는다', () => {
    expect(safeName('..\\..\\a:b?.txt', 60)).toBe('a b .txt');
    expect(safeName('CON.txt', 60)).toBe('_CON.txt');
    expect(safeName(`${'가'.repeat(100)}.hwp`, 20)).toHaveLength(20);
  });

  it('실행 중에는 두 번째 실행을 막고, 죽은 실행의 잠금은 푼다', async () => {
    const release = await acquireLock(config.dataDir);
    expect(await acquireLock(config.dataDir)).toBeUndefined();
    await release!();
    await writeFile(join(config.dataDir, 'sync.lock'), JSON.stringify({ pid: 999999999, at: Date.now() }));
    expect(await acquireLock(config.dataDir)).toBeDefined();
  });
});

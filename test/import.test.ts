// 합성 mbox를 가져오고, 같은 메일을 모형 IMAP 수집이 다시 내려받지 않는지와 화면 API를 확인한다.
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import iconv from 'iconv-lite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { checkSettings } from '../src/check.ts';
import { connectImap, ImapError } from '../src/imap.ts';
import { findThunderbirdMailboxes, importMbox } from '../src/import.ts';
import { openLedger } from '../src/ledger.ts';
import { readMbox } from '../src/mbox.ts';
import { readSettings, writeSettings } from '../src/settings.ts';
import { scanPath } from '../src/sources.ts';
import { sync } from '../src/sync.ts';
import { mail, MockImap } from './mock-imap.ts';

const separator = 'From - Mon Dec 14 09:30:00 2026\r\n';
const stored = (raw: Buffer, status = '0001') =>
  Buffer.concat([Buffer.from(`${separator}X-Mozilla-Status: ${status}\r\nX-Mozilla-Status2: 00000000\r\nX-Mozilla-Keys:          \r\n`), raw, Buffer.from('\r\n')]);

// 긴 제목은 접힌 헤더가 된다.
const first = mail(1, 'first\r\n second line', 'From here on, this is body text.\r\nFrom Monday too.\r\n');
const second = mail(2, 'second', 'two\r\n');
const deleted = mail(3, 'deleted', 'gone\r\n');

let root: string;
let file: string;
let config: { archiveDir: string; emlDir: string; dataDir: string; maxMessageBytes: number };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'wmail-'));
  config = { archiveDir: join(root, 'archive'), emlDir: join(root, 'eml'), dataDir: join(root, 'data'), maxMessageBytes: 1024 * 1024 };
  file = join(root, 'INBOX');
  await writeFile(file, Buffer.concat([stored(first), stored(deleted, '0009'), stored(second)]));
});

afterEach(() => rm(root, { recursive: true, force: true }));

const count = async (dir: string, extension: string) => (await readdir(dir, { recursive: true })).filter((f) => f.endsWith(extension)).length;

describe('메일함 파일 가져오기', () => {
  it('메일을 나누고, 지운 메일과 Thunderbird 표시 줄은 뺀다', async () => {
    const messages = [];
    for await (const m of readMbox(file, 1024 * 1024)) messages.push(m.raw!.toString('latin1'));
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe(`${first.toString('latin1')}\r\n`);
    expect(messages[1]).toContain('Subject: second');
  });

  it('조각 경계에 걸친 구분 줄도 찾고, 큰 메일은 건너뛴다', async () => {
    const big = mail(4, 'big', `${'x'.repeat(4 * 1024 * 1024 - 250)}\r\n`);
    await writeFile(file, Buffer.concat([stored(big), stored(second)]));
    const messages = [];
    for await (const m of readMbox(file, 8 * 1024 * 1024)) messages.push(m.raw?.length);
    expect(messages).toHaveLength(2);
    const limited = [];
    for await (const m of readMbox(file, 1000)) limited.push(Boolean(m.raw));
    expect(limited).toEqual([false, true]);
  });

  it('복제본으로 저장하고 원래 파일은 그대로 두며, IMAP 수집이 같은 메일을 다시 내려받지 않는다', async () => {
    const before = await readFile(file);
    const modified = (await stat(file)).mtimeMs;
    const partial = await importMbox({ config, file, mailbox: 'INBOX', limit: 1 });
    expect(partial).toMatchObject({ ok: true, collected: 1, more: true });
    expect(await readdir(join(config.dataDir, 'import'))).toHaveLength(1);
    expect(await importMbox({ config, file, mailbox: 'INBOX' })).toMatchObject({ ok: true, collected: 1, duplicates: 1, more: false });
    expect(await readdir(join(config.dataDir, 'import'))).toHaveLength(0);
    expect(await readFile(file)).toEqual(before);
    expect((await stat(file)).mtimeMs).toBe(modified);
    expect(await count(config.emlDir, '.eml')).toBe(2);

    const fresh = mail(9, 'new one', 'new\r\n');
    const imap = new MockImap({ INBOX: { uidValidity: 1, messages: [first, second, fresh].map((raw, i) => ({ uid: i + 1, raw })) } });
    await imap.start();
    try {
      const summary = await sync({
        config: { ...config, mailboxes: ['INBOX'] },
        openSource: () => connectImap({ host: '127.0.0.1', port: imap.port, security: 'none', user: 'u', password: 'p' }),
      });
      expect(summary).toMatchObject({ collected: 1, duplicates: 2 });
      // 본문 전체를 요청한 것은 새 메일 하나뿐이다.
      expect(imap.commands.filter((c) => c.includes('BODY.PEEK[]')).map((c) => c.split(' ')[2])).toEqual(['3']);
    } finally {
      await imap.stop();
    }
  });

  it('보관 폴더를 옮기거나 서버가 주는 머리 정보가 달라도 저장한 메일을 다시 쓰지 않는다', async () => {
    const dateless = Buffer.from('Message-ID: <nodate@example.com>\r\nFrom: a@example.com\r\nSubject: no date\r\n\r\nx\r\n');
    await writeFile(file, Buffer.concat([stored(first), stored(dateless)]));
    await importMbox({ config, file, mailbox: 'INBOX' });
    // 경로가 길어지면 폴더 이름의 제목이 줄어들 수 있다.
    const moved = { ...config, archiveDir: join(root, 'moved'.padEnd(80, '-'), 'archive') };
    await mkdir(join(moved.archiveDir, '..'), { recursive: true });
    await rename(config.archiveDir, moved.archiveDir);
    expect(await importMbox({ config: moved, file, mailbox: 'INBOX' })).toMatchObject({ collected: 0, duplicates: 2 });

    const imap = new MockImap({ INBOX: { uidValidity: 1, messages: [first, dateless].map((raw, i) => ({ uid: i + 1, raw })) } });
    await imap.start();
    try {
      const open = () => connectImap({ host: '127.0.0.1', port: imap.port, security: 'none', user: 'u', password: 'p' });
      const summary = await sync({
        config: { ...moved, mailboxes: ['INBOX'] },
        openSource: async () => {
          const source = await open();
          // 원문과 다른 머리 정보를 돌려주는 서버
          return { ...source, info: async (uids) => (await source.info(uids)).map((m) => ({ ...m, headers: Buffer.from('Subject: other\r\n\r\n') })) };
        },
      });
      expect(summary).toMatchObject({ ok: true, collected: 0, duplicates: 2, redownloaded: 2 });
      expect(await count(moved.emlDir, '.eml')).toBe(2);
    } finally {
      await imap.stop();
    }
  });

  it('빠른 시작은 가져온 날짜 무렵부터만 받고, 전체 검증이 그 전의 빠진 메일을 채운다', async () => {
    await importMbox({ config, file, mailbox: 'INBOX' });
    const at = (id: number, received: string) => ({ uid: id, received, raw: mail(id, `server ${id}`, 'x\r\n') });
    const imap = new MockImap({
      INBOX: { uidValidity: 1, messages: [at(5, '2026-11-01'), { uid: 6, received: '2026-12-14', raw: first }, at(7, '2026-12-15')] },
    });
    await imap.start();
    try {
      const run = (options: { recent?: boolean; full?: boolean }) =>
        sync({
          config: { ...config, mailboxes: ['INBOX'] },
          openSource: () => connectImap({ host: '127.0.0.1', port: imap.port, security: 'none', user: 'u', password: 'p' }),
          ...options,
        });
      const quick = await run({ recent: true });
      expect(quick.mailboxes['INBOX']).toEqual({ checked: 2, collected: 1, duplicates: 1, failed: 0 });
      expect(quick.events).toContain('recent_only:INBOX');
      expect((await run({})).mailboxes['INBOX']!.checked).toBe(0);
      expect((await run({ full: true })).mailboxes['INBOX']).toEqual({ checked: 3, collected: 1, duplicates: 2, failed: 0 });
    } finally {
      await imap.stop();
    }
  });

  it('서버가 보낸이·제목을 다르게 줘도 내려받지 않고, 연결이 끊기면 다시 접속해 이어간다', async () => {
    await importMbox({ config, file, mailbox: 'INBOX' });
    const fresh = mail(9, 'new one', 'new\r\n');
    const imap = new MockImap({ INBOX: { uidValidity: 1, messages: [first, second, fresh].map((raw, i) => ({ uid: i + 1, raw })) } });
    await imap.start();
    try {
      let opened = 0;
      const summary = await sync({
        config: { ...config, mailboxes: ['INBOX'] },
        full: true,
        retryDelayMs: 1,
        openSource: async () => {
          const source = await connectImap({ host: '127.0.0.1', port: imap.port, security: 'none', user: 'u', password: 'p' });
          const attempt = ++opened;
          return {
            ...source,
            info: async (uids) =>
              (await source.info(uids)).map((m) => ({ ...m, headers: Buffer.from(Buffer.from(m.headers).toString('latin1').replace(/^Subject:.*(\r\n[ \t].*)*/m, 'Subject: rewritten')) })),
            // 첫 접속은 새 메일을 내려받다가 끊긴다.
            read: (uid) => {
              if (attempt === 1) throw new ImapError('imap_noconnection');
              return source.read(uid);
            },
          };
        },
      });
      expect(opened).toBe(2);
      expect(summary).toMatchObject({ ok: true, collected: 1, redownloaded: 0, events: ['reconnected'] });
      expect(imap.commands.filter((c) => c.includes('BODY.PEEK[]')).map((c) => c.split(' ')[2])).toEqual(['3']);
    } finally {
      await imap.stop();
    }
  });

  it('지운 메일은 다시 받지 않고, 보관 시작일 앞의 메일은 저장하지 않는다', async () => {
    await importMbox({ config, file, mailbox: 'INBOX' });
    const month = join(config.archiveDir, 'INBOX', '2026-12');
    const gone = (await readdir(month)).find((n) => n.includes('_second_'))!;
    await rm(join(month, gone), { recursive: true });
    const old = Buffer.from('Message-ID: <old@example.com>\r\nDate: Wed, 1 Jan 2020 09:00:00 +0900\r\nFrom: a@example.com\r\nSubject: old\r\n\r\nx\r\n');
    const imap = new MockImap({ INBOX: { uidValidity: 1, messages: [first, second, old].map((raw, i) => ({ uid: i + 1, raw })) } });
    await imap.start();
    try {
      const full = () =>
        sync({
          config: { ...config, mailboxes: ['INBOX'], since: new Date('2026-01-01T00:00:00') },
          full: true,
          openSource: () => connectImap({ host: '127.0.0.1', port: imap.port, security: 'none', user: 'u', password: 'p' }),
        });
      expect(await full()).toMatchObject({ collected: 0, duplicates: 1, removed: 1, excluded: 1 });
      expect(await importMbox({ config, file, mailbox: 'INBOX' })).toMatchObject({ collected: 0, removed: 1 });

      const ledger = await openLedger(config.dataDir, config.archiveDir);
      const removed = await ledger.removed();
      expect(removed).toHaveLength(1);
      await ledger.forget(removed);
      expect(await full()).toMatchObject({ collected: 1, removed: 0 });
    } finally {
      await imap.stop();
    }
  });

  it('Thunderbird 프로필에서 메일함 파일만 찾고 한글 이름을 푼다', async () => {
    const account = join(root, 'Thunderbird', 'Profiles', 'p', 'ImapMail', 'mail.example.com');
    await mkdir(account, { recursive: true });
    await writeFile(join(account, 'INBOX'), 'x'.repeat(10));
    await writeFile(join(account, 'INBOX.msf'), 'index');
    await writeFile(join(account, iconv.encode('휴지통', 'utf-7-imap').toString('latin1')), 'x');
    expect((await findThunderbirdMailboxes(root)).map((m) => m.mailbox)).toEqual(['INBOX', '휴지통']);
  });
});

describe('가져올 원본 찾기와 설정 확인', () => {
  it('폴더에서 mbox와 .eml 폴더만 찾는다', async () => {
    const dir = join(root, 'export');
    await mkdir(join(dir, '보관'), { recursive: true });
    await writeFile(join(dir, 'takeout.mbox'), stored(first));
    await writeFile(join(dir, 'notes.txt'), 'not mail');
    await writeFile(join(dir, '보관', 'a.eml'), second);
    const found = await scanPath(dir);
    expect(found.map((s) => [s.kind, s.mailbox]).sort()).toEqual([['eml', '보관'], ['mbox', 'takeout']]);
    expect(await scanPath(join(dir, 'notes.txt'))).toEqual([]);
  });

  it('잘못 입력한 폴더와 서버 주소를 항목별로 알려 준다', async () => {
    const levels = async (settings: Record<string, string>) =>
      Object.fromEntries((await checkSettings(settings, root)).map((c) => [c.field, c.level]));
    expect(await levels({ ARCHIVE_DIR: '메일' })).toEqual({ ARCHIVE_DIR: 'error' });
    expect(await levels({ ARCHIVE_DIR: file })).toMatchObject({ ARCHIVE_DIR: 'error' });
    expect(await levels({ ARCHIVE_DIR: `"${join(root, 'new')}"`, SAVE_EML: 'on', IMAP_HOST: 'https://imap.example.com', IMAP_PORT: 'abc' })).toMatchObject({
      ARCHIVE_DIR: 'warn',
      EML_DIR: 'ok',
      IMAP_HOST: 'error',
      IMAP_PORT: 'error',
    });
    expect(await levels({ ARCHIVE_DIR: config.archiveDir, SAVE_EML: 'on', EML_DIR: join(config.archiveDir, 'x') })).toMatchObject({ EML_DIR: 'error' });
    expect(await levels({ ARCHIVE_DIR: config.archiveDir, EML_DIR: join(config.archiveDir, 'x') })).not.toHaveProperty('EML_DIR');
  });
});

describe('화면 API', () => {
  it('설정을 저장하되 비밀번호를 돌려주지 않고, 토큰 없는 요청을 거절하며, 가져오기를 실행한다', async () => {
    const envFile = join(root, '.env');
    const app = createApp(root, envFile);
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    try {
      const token = /const TOKEN = '([0-9a-f]+)'/.exec(await (await fetch(url)).text())![1]!;
      const call = async (path: string, body?: object) => {
        const response = await fetch(url + path, { method: body ? 'POST' : 'GET', headers: { 'x-wmail-token': token }, body: body && JSON.stringify(body) });
        return { status: response.status, body: (await response.json()) as any };
      };
      expect((await fetch(`${url}/api/settings`)).status).toBe(403);

      const password = `p#w 'd"`;
      const settings = { ARCHIVE_DIR: config.archiveDir, DATA_DIR: config.dataDir, IMAP_PASSWORD: password, SAVE_EML: 'on', EML_DIR: config.emlDir };
      expect((await call('/api/settings', { ...settings, EML_DIR: join(config.archiveDir, 'x') })).status).toBe(400);
      expect((await call('/api/settings', settings)).status).toBe(200);
      expect((await call('/api/settings', { ...settings, IMAP_PASSWORD: '' })).status).toBe(200);
      expect((await readSettings(envFile)).IMAP_PASSWORD).toBe(password);
      const read = await call('/api/settings');
      expect(read.body.hasPassword).toBe(true);
      expect(JSON.stringify(read.body)).not.toContain('p#w');

      const eml = join(root, 'export');
      await mkdir(eml);
      await writeFile(join(eml, 'a.eml'), mail(7, 'from eml', 'x\r\n'));
      const items = [{ path: file, kind: 'mbox', mailbox: 'INBOX' }, { path: eml, kind: 'eml', mailbox: 'Archive' }];
      expect((await call('/api/import', { items: [] })).status).toBe(400);
      expect((await call('/api/import', { items, limit: '' })).status).toBe(200);
      let job: any;
      do {
        await new Promise((r) => setTimeout(r, 50));
        job = (await call('/api/status')).body.job;
      } while (job.running);
      expect(job.summary).toMatchObject({ ok: true, collected: 3 });
      expect((await call('/api/overview')).body).toMatchObject({ configured: true, imapReady: false, lastSync: null, setup: { importDone: true, completed: false } });
      const month = join(config.archiveDir, 'INBOX', '2026-12');
      const gone = (await readdir(month)).find((n) => n.includes('_second_'))!;
      await rm(join(month, gone), { recursive: true });
      expect((await call('/api/removed')).body).toMatchObject({ count: 1 });
      expect((await call('/api/tidy', { eml: true })).body).toEqual({ emails: 1 });
      expect(await readFile(join(month, '목록.md'), 'utf8')).not.toContain('_second_');
      expect((await call('/api/restore', {})).body).toEqual({ count: 1 });
      expect((await call('/api/removed')).body).toMatchObject({ count: 0 });
      expect((await call('/api/setup', { mode: 'nope' })).status).toBe(400);
      expect((await call('/api/setup', { mode: 'quick' })).body.setup).toMatchObject({ mode: 'quick', importDone: true });
    } finally {
      app.close();
    }
  });

  it('설정 파일에 경로와 비밀번호를 그대로 남긴다', async () => {
    const path = join(root, '.env');
    const settings = { ARCHIVE_DIR: 'D:\\new folder\\메일', IMAP_PASSWORD: 'a#b$c d\\n' };
    await writeSettings(path, settings);
    expect(await readSettings(path)).toEqual(settings);
  });
});

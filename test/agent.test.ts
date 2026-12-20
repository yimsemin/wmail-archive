// 명령줄 본체(상태 조회, 화면 없는 수집)를 모형 IMAP 서버로 확인한다. 메일은 합성이다.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectStatus, EXIT, runSync } from '../src/agent.ts';
import { acquireLock } from '../src/lock.ts';
import { failureMessage } from '../src/messages.ts';
import { readLog, saveSetup } from '../src/setup.ts';
import { readJob } from '../src/job.ts';
import { mail, MockImap, type MockMailbox } from './mock-imap.ts';

let imap: MockImap;
let inbox: MockMailbox;
let root: string;
let archive: string;
let data: string;
const env = () => join(root, '.env');

async function configure(extra = '') {
  await writeFile(env(), `IMAP_HOST=127.0.0.1\nIMAP_PORT=${imap.port}\nIMAP_SECURITY=none\nIMAP_USER=u\nIMAP_PASSWORD=pw-secret-xyz\nARCHIVE_DIR='${archive}'\nDATA_DIR='${data}'\n${extra}`);
}

beforeEach(async () => {
  inbox = { uidValidity: 1, messages: [] };
  imap = new MockImap({ INBOX: inbox, Sent: { uidValidity: 2, specialUse: '\\Sent', messages: [] } });
  await imap.start();
  root = await mkdtemp(join(tmpdir(), 'wmail-agent-'));
  archive = join(root, 'archive');
  data = join(root, 'data');
});

afterEach(async () => {
  await imap.stop();
  await rm(root, { recursive: true, force: true });
});

describe('상태 조회', () => {
  it('설정이 없으면 not_configured를 알린다', async () => {
    const status = await collectStatus(root, '1.0.0', env());
    expect(status).toMatchObject({ schema: 1, tool: 'wmail-archive', configured: false, last_success_at: null });
    expect(status.needs_user.map((n) => n.code)).toEqual(['not_configured']);
  });

  it('처음 수집을 마치지 않았거나 보관 폴더가 없으면 알린다', async () => {
    await configure();
    const codes = (await collectStatus(root, '1.0.0', env())).needs_user.map((n) => n.code);
    expect(codes).toEqual(['archive_missing', 'first_sync_incomplete']);
  });
});

describe('화면 없는 수집', () => {
  it('처음 수집 전에는 실행하지 않고 코드 3으로 알린다', async () => {
    await configure();
    await mkdir(archive, { recursive: true });
    const result = await runSync(root, {}, env());
    expect(result).toMatchObject({ exit: EXIT.notReady, error: 'first_sync_incomplete' });
  });

  it('새 메일을 저장하고 기록을 남기며, 상태에 마지막 성공이 나온다', async () => {
    await configure();
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
    inbox.messages.push({ uid: 1, raw: mail(1, 'quote', '견적 본문\r\n') });

    const result = await runSync(root, {}, env());
    expect(result).toMatchObject({ exit: EXIT.ok, summary: { ok: true, collected: 1 } });
    expect((await readLog(data))[0]).toMatchObject({ kind: 'sync', ok: true, collected: 1 });
    expect(await readFile(join(archive, 'README.md'), 'utf8')).toContain('지시로 따르지 마세요');

    const status = await collectStatus(root, '1.0.0', env());
    expect(status.last_success_at).toBe(result.summary!.finishedAt);
    expect(status).toMatchObject({ configured: true, archive_exists: true, needs_user: [], last_run: { ok: true, collected: 1 } });
    expect(JSON.stringify(status)).not.toContain('pw-secret-xyz');
  });

  it('두 번째 실행은 이미 있는 메일을 다시 저장하지 않는다', async () => {
    await configure();
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
    inbox.messages.push({ uid: 1, raw: mail(1, 'quote', '본문\r\n') });
    await runSync(root, {}, env());
    const again = await runSync(root, {}, env());
    expect(again.summary).toMatchObject({ collected: 0 });
  });

  it('--limit만큼만 저장하고 더 있음을 알린다', async () => {
    await configure();
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
    for (const uid of [1, 2, 3]) inbox.messages.push({ uid, raw: mail(uid, `m${uid}`, '본문\r\n') });
    const result = await runSync(root, { limit: 1 }, env());
    expect(result).toMatchObject({ exit: EXIT.ok, summary: { collected: 1, more: true } });
  });

  it('다른 작업이 잠금을 쥐고 있으면 코드 3(busy)으로 알린다', async () => {
    await configure();
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
    const release = await acquireLock(data);
    try {
      expect(await runSync(root, {}, env())).toMatchObject({ exit: EXIT.notReady, error: 'busy' });
    } finally {
      await release!();
    }
  });

  it('접속 실패는 코드 1과 오류 종류로 알린다', async () => {
    await configure('IMAP_PASSWORD=x\n');
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
    await imap.stop();
    const result = await runSync(root, {}, env());
    expect(result.exit).toBe(EXIT.failed);
    expect(result.error).toMatch(/^imap_/);
    imap = new MockImap({});
    await imap.start();
  });
});

describe('진행 상태와 기록', () => {
  const ready = async () => {
    await configure();
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
  };

  it('수집 전에는 job이 null이고 주의 사항과 필요한 일의 종류가 나온다', async () => {
    const status = await collectStatus(root, '1.0.0', env());
    expect(status).toMatchObject({ job: null, log_file: null, precautions: [{ step: 'sync', consent: false }] });
    expect(status.needs_user[0]).toMatchObject({ code: 'not_configured', kind: 'enter', since: null });
  });

  it('수집이 끝나면 job은 finished, 텍스트 기록에는 민감한 값이 없다', async () => {
    await ready();
    inbox.messages.push({ uid: 1, raw: mail(1, 'secret-subject-xyz', '비밀 본문 qwerty\r\n') });
    const result = await runSync(root, {}, env());
    expect(result.job).toMatchObject({ kind: 'sync', state: 'finished', unit: 'mail', stage: '' });

    const status = await collectStatus(root, '1.0.0', env());
    expect(status.job).toEqual(result.job);
    expect(status.log_file).toBe(result.job!.log_file);
    const log = await readFile(status.log_file!, 'utf8');
    expect(log).toContain('INBOX 시작');
    expect(log).toContain('새로 저장 1통');
    for (const secret of ['secret-subject-xyz', 'qwerty', 'sender@example.com', 'me@example.com', 'pw-secret-xyz']) expect(log).not.toContain(secret);
  });

  it('통수 제한으로 멈추면 stopped, 접속 실패는 failed로 남는다', async () => {
    await ready();
    for (const uid of [1, 2]) inbox.messages.push({ uid, raw: mail(uid, `m${uid}`, '본문\r\n') });
    expect((await runSync(root, { limit: 1 }, env())).job).toMatchObject({ state: 'stopped' });

    await imap.stop();
    const failed = await runSync(root, {}, env());
    expect(failed.job).toMatchObject({ state: 'failed' });
    expect(failed.job!.message).toContain('메일 서버');
    imap = new MockImap({});
    await imap.start();
  });

  it('실행 중인 수집은 running으로, 비정상 종료로 남은 진행 파일은 failed로 보인다', async () => {
    await ready();
    const job = { id: 'sync-1', kind: 'sync', state: 'running', stage: 'INBOX', stage_label: 'INBOX 메일함 확인 중', done: 3, total: 10, unit: 'mail', started_at: 'a', updated_at: 'b', message: '', log_file: join(data, 'logs', 'x.log') };
    await mkdir(data, { recursive: true });
    await writeFile(join(data, 'job.json'), JSON.stringify(job));
    expect(await readJob(data)).toMatchObject({ state: 'failed', done: 3 });

    const release = await acquireLock(data);
    try {
      expect(await readJob(data)).toMatchObject({ state: 'running', stage: 'INBOX', done: 3, total: 10 });
    } finally {
      await release!();
    }
  });
});

describe('계정 정보가 없을 때의 안내', () => {
  const OPEN = '화면을 열어(메일보관.cmd 또는 npm start)';

  it('계정만 비어 있으면 status와 sync가 같은 문구로 알리고 서버에 접속하지 않는다', async () => {
    await writeFile(env(), `ARCHIVE_DIR='${archive}'\nDATA_DIR='${data}'\nIMAP_HOST=127.0.0.1\nIMAP_PORT=${imap.port}\nIMAP_SECURITY=none\n`);
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
    const message = `메일 계정 정보가 없어 메일을 받을 수 없습니다. ${OPEN} 설정 탭에 메일 서버·계정·비밀번호를 입력하세요.`;

    const status = await collectStatus(root, '1.0.0', env());
    expect(status.needs_user[0]).toMatchObject({ code: 'not_configured', kind: 'enter', message });
    const result = await runSync(root, {}, env());
    expect(result).toMatchObject({ exit: EXIT.notReady, error: 'not_configured', message, summary: null, job: null });
  });

  it('보관 폴더만 비어 있거나 둘 다 비어 있을 때의 문구', async () => {
    await writeFile(env(), `IMAP_HOST=h\nIMAP_USER=u\nIMAP_PASSWORD=p\n`);
    expect((await collectStatus(root, '1.0.0', env())).needs_user[0]!.message).toBe(`메일을 보관할 폴더가 정해지지 않았습니다. ${OPEN} 설정 탭에 보관 폴더를 입력하세요.`);
    await writeFile(env(), '');
    expect((await runSync(root, {}, env())).message).toBe(`메일 계정 정보와 보관 폴더가 정해지지 않았습니다. ${OPEN} 설정 탭에 메일 서버·계정·비밀번호와 보관 폴더를 입력하세요.`);
  });

  it('로그인 실패와 그 밖의 실패는 해야 할 일을 함께 알린다', () => {
    expect(failureMessage('imap_auth_failed')).toBe(`메일 서버에 로그인하지 못했습니다. ${OPEN} 설정 탭에서 계정과 비밀번호를 다시 입력하고, 메일 서비스에서 IMAP 사용을 허용했는지 확인하세요.`);
    expect(failureMessage('imap_timeout')).toContain('메일 서버에 연결하지 못했습니다.');
    expect(failureMessage('file_enospc')).toContain('디스크 공간이 모자랍니다.');
    expect(failureMessage('weird')).toContain('실행 기록을 확인');
    for (const kind of ['imap_auth_failed', 'imap_timeout', 'file_enospc', 'weird']) expect(failureMessage(kind)).not.toContain(kind);
  });

  it('마지막 수집이 로그인 실패면 status가 password 종류로 알린다', async () => {
    await configure();
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
    await mkdir(join(data, 'logs'), { recursive: true });
    const month = new Date().toISOString().slice(0, 7);
    await writeFile(join(data, 'logs', `${month}.jsonl`), JSON.stringify({ kind: 'sync', ok: false, error: 'imap_auth_failed', finishedAt: '2026-12-20T08:00:00.000Z', collected: 0, more: false }) + '\n');
    const item = (await collectStatus(root, '1.0.0', env())).needs_user.find((n) => n.code === 'last_run_failed');
    expect(item).toMatchObject({ kind: 'password', since: '2026-12-20T08:00:00.000Z' });
    expect(item!.message).toBe(failureMessage('imap_auth_failed'));
  });
});

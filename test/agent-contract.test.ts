// 명령줄 규격(docs/agent-interface.md)의 골든 시험: 항목이나 형식이 바뀌면 여기서 먼저 실패한다.
// 항목 추가는 같은 규격 번호 안에서 허용하므로 필수 항목의 존재와 형식만 고정한다. 이름 변경·삭제·뜻 변경은 규격 번호를 올려야 한다.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_SCHEMA, CAPABILITIES, collectStatus, runSync, SUPPORTED_SCHEMAS, syncReport } from '../src/agent.ts';
import { saveSetup } from '../src/setup.ts';
import { mail, MockImap, type MockMailbox } from './mock-imap.ts';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const STATUS_KEYS = ['schema', 'tool', 'version', 'capabilities', 'configured', 'entry', 'archive_dir', 'archive_exists', 'last_success_at', 'last_run', 'job', 'log_file', 'precautions', 'needs_user'];
const JOB_KEYS = ['id', 'kind', 'state', 'stage', 'stage_label', 'done', 'total', 'unit', 'started_at', 'updated_at', 'message', 'log_file'];
const LAST_RUN_KEYS = ['at', 'ok', 'error', 'collected', 'more'];
const NEEDS_USER_KEYS = ['code', 'kind', 'message', 'since'];
const PRECAUTION_KEYS = ['step', 'message', 'consent'];
const SYNC_KEYS = ['schema', 'ok', 'error', 'message', 'summary', 'job'];
const REQUIRED_CAPABILITIES = ['status', 'sync', 'sync_full', 'job', 'precautions'];

let imap: MockImap;
let inbox: MockMailbox;
let root: string;
const env = () => join(root, '.env');
const keys = (value: object) => Object.keys(value).sort();
const sorted = (list: string[]) => [...list].sort();

beforeEach(async () => {
  inbox = { uidValidity: 1, messages: [{ uid: 1, raw: mail(1, 'quote', '본문\r\n') }] };
  imap = new MockImap({ INBOX: inbox, Sent: { uidValidity: 2, specialUse: '\\Sent', messages: [] } });
  await imap.start();
  root = await mkdtemp(join(tmpdir(), 'wmail-contract-'));
});

afterEach(async () => {
  await imap.stop();
  await rm(root, { recursive: true, force: true });
});

describe('status --json 규격 1', () => {
  it('규격 번호와 지원 목록', () => {
    expect(AGENT_SCHEMA).toBe(1);
    expect(SUPPORTED_SCHEMAS).toContain(AGENT_SCHEMA);
    for (const name of REQUIRED_CAPABILITIES) expect(CAPABILITIES).toContain(name);
  });

  it('설정 전: 필수 항목과 형식', async () => {
    const status = await collectStatus(root, '1.2.3', env());
    expect(keys(status)).toEqual(sorted(STATUS_KEYS));
    expect(status).toMatchObject({ schema: 1, tool: 'wmail-archive', version: '1.2.3', configured: false, entry: null, archive_dir: null, archive_exists: false, last_success_at: null, last_run: null, job: null, log_file: null });
    expect(status.capabilities).toEqual([...CAPABILITIES]);
    expect(status.precautions.map(keys)).toEqual([sorted(PRECAUTION_KEYS)]);
    expect(status.precautions[0]).toMatchObject({ step: 'sync', consent: false });
    expect(status.needs_user.map(keys)).toEqual([sorted(NEEDS_USER_KEYS)]);
    expect(status.needs_user[0]).toMatchObject({ code: 'not_configured', kind: 'enter', since: null });
  });

  it('수집 뒤: last_run, job, log_file의 형식', async () => {
    const archive = join(root, 'archive');
    const data = join(root, 'data');
    await writeFile(env(), `IMAP_HOST=127.0.0.1\nIMAP_PORT=${imap.port}\nIMAP_SECURITY=none\nIMAP_USER=u\nIMAP_PASSWORD=pw\nARCHIVE_DIR='${archive}'\nDATA_DIR='${data}'\n`);
    await mkdir(archive, { recursive: true });
    await saveSetup(data, { completed: true });
    const result = await runSync(root, {}, env());

    const status = await collectStatus(root, '1.2.3', env());
    expect(keys(status)).toEqual(sorted(STATUS_KEYS));
    expect(status.last_success_at).toMatch(ISO);
    expect(keys(status.last_run!)).toEqual(sorted(LAST_RUN_KEYS));
    expect(status.last_run).toMatchObject({ ok: true, error: null, collected: 1, more: false });
    expect(status.last_run!.at).toMatch(ISO);
    expect(keys(status.job!)).toEqual(sorted(JOB_KEYS));
    expect(status.job).toMatchObject({ kind: 'sync', state: 'finished', unit: 'mail', stage: '' });
    expect(status.job!.started_at).toMatch(ISO);
    expect(status.job!.updated_at).toMatch(ISO);
    expect(typeof status.job!.done).toBe('number');
    expect(typeof status.job!.total).toBe('number');
    expect(status.log_file).toBe(status.job!.log_file);
    expect(status.entry).toBe(join(archive, 'README.md'));
    expect(status.needs_user).toEqual([]);

    const report = syncReport(result);
    expect(keys(report)).toEqual(sorted(SYNC_KEYS));
    expect(report).toMatchObject({ schema: 1, ok: true, error: null });
    expect(report.job).toEqual(status.job);
  });
});

// 화면 서버의 종료: 실행 중인 작업을 중지시키고 잠금·진행 기록을 정리한 뒤 끝나는지 확인한다.
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { APP_ID, createApp, type AppServer } from '../src/app.ts';
import { readJob } from '../src/job.ts';
import { mail, MockImap } from './mock-imap.ts';

let imap: MockImap;
let root: string;
let app: AppServer | undefined;

beforeEach(async () => {
  imap = new MockImap({ INBOX: { uidValidity: 1, messages: Array.from({ length: 20 }, (_, i) => ({ uid: i + 1, raw: mail(i + 1, `m${i}`, '본문\r\n') })) }, Sent: { uidValidity: 2, specialUse: '\\Sent', messages: [] } });
  await imap.start();
  root = await mkdtemp(join(tmpdir(), 'wmail-shutdown-'));
});

afterEach(async () => {
  await new Promise((done) => (app ? app.close(done) : done(undefined)));
  await imap.stop();
  await rm(root, { recursive: true, force: true });
});

it('작업 중에 stopJob을 부르면 작업이 끝나고 잠금이 풀리며 진행 기록이 running으로 남지 않는다', async () => {
  const data = join(root, 'data');
  const envFile = join(root, '.env');
  await writeFile(envFile, `IMAP_HOST=127.0.0.1\nIMAP_PORT=${imap.port}\nIMAP_SECURITY=none\nIMAP_USER=u\nIMAP_PASSWORD=pw\nARCHIVE_DIR='${join(root, 'archive')}'\nDATA_DIR='${data}'\n`);
  app = createApp(root, envFile);
  await new Promise<void>((done) => app!.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;

  expect(await (await fetch(`${base}/api/ping`)).json()).toEqual({ app: APP_ID, root });
  const token = /const TOKEN = '([0-9a-f]+)'/.exec(await (await fetch(base)).text())?.[1];
  expect(token).toBeTruthy();
  const response = await fetch(`${base}/api/sync`, { method: 'POST', headers: { 'x-wmail-token': token!, 'content-type': 'application/json' }, body: '{}' });
  expect(await response.json()).toEqual({ started: true });

  await app.stopJob();
  expect(existsSync(join(data, 'sync.lock'))).toBe(false);
  expect((await readJob(data))?.state).not.toBe('running');
});

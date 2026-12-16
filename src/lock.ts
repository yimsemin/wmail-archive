import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 다른 실행이 있으면 undefined, 없으면 잠금을 푸는 함수를 돌려준다. */
export async function acquireLock(dataDir: string): Promise<(() => Promise<void>) | undefined> {
  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, 'sync.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(path, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: 'wx' });
      return () => rm(path, { force: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    let owner: { pid?: number; at?: number } = {};
    try {
      owner = JSON.parse(await readFile(path, 'utf8')) as typeof owner;
    } catch {
      // 쓰다 만 잠금 파일은 낡은 것으로 본다.
    }
    // 재부팅 전의 잠금은 프로세스 번호가 재사용됐을 수 있어 버린다.
    const afterBoot = (owner.at ?? 0) > Date.now() - uptime() * 1000;
    if (afterBoot && owner.pid && alive(owner.pid)) return undefined;
    await rm(path, { force: true });
  }
  return undefined;
}

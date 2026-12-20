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

type Owner = { pid?: number; at?: number };

/** 잠금 주인이 지금도 실행 중인지. 재부팅 전의 잠금은 프로세스 번호가 재사용됐을 수 있어 낡은 것으로 본다. */
function ownerAlive(owner: Owner): boolean {
  const afterBoot = (owner.at ?? 0) > Date.now() - uptime() * 1000;
  return afterBoot && Boolean(owner.pid) && alive(owner.pid as number);
}

/** 잠금을 쥔 실행이 살아 있는지(잠금을 얻지는 않는다). */
export async function lockHeld(dataDir: string): Promise<boolean> {
  try {
    return ownerAlive(JSON.parse(await readFile(join(dataDir, 'sync.lock'), 'utf8')) as Owner);
  } catch {
    return false;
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
    let owner: Owner = {};
    try {
      owner = JSON.parse(await readFile(path, 'utf8')) as typeof owner;
    } catch {
      // 쓰다 만 잠금 파일은 낡은 것으로 본다.
    }
    if (ownerAlive(owner)) return undefined;
    await rm(path, { force: true });
  }
  return undefined;
}

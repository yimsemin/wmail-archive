/** 처음 설정이 어느 단계까지 왔는지 데이터 폴더의 setup.json에 기록한다. 흐름은 docs/workflow.md를 따른다. */
import { appendFile, mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localTime, writeAtomic } from './store.ts';

export const SETUP_MODES = ['full', 'verify', 'quick'] as const;
export type SetupMode = (typeof SETUP_MODES)[number];

export interface Setup {
  schemaVersion: 1;
  /** full: 처음부터 받기, verify: 가져온 뒤 전체 검증, quick: 가져온 뒤 최신만 */
  mode?: SetupMode | undefined;
  importDone: boolean;
  accountChecked: boolean;
  completed: boolean;
}

/** 실행 기록 한 줄을 그 달의 파일 끝에 덧붙인다. */
export async function writeLog(dataDir: string, entry: object): Promise<void> {
  const month = localTime(new Date()).day.slice(0, 7);
  await mkdir(join(dataDir, 'logs'), { recursive: true });
  await appendFile(join(dataDir, 'logs', `${month}.jsonl`), `${JSON.stringify(entry)}\n`);
}

/** 실행 기록을 최근 것부터 돌려준다. */
export async function readLog(dataDir: string): Promise<Record<string, unknown>[]> {
  const dir = join(dataDir, 'logs');
  const names = (await readdir(dir).catch(() => [])).filter((n) => n.endsWith('.jsonl')).sort().reverse();
  const entries: Record<string, unknown>[] = [];
  for (const name of names) {
    for (const line of (await readFile(join(dir, name), 'utf8')).trim().split('\n').reverse()) {
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // 쓰다가 끊긴 줄은 건너뛴다.
      }
    }
  }
  return entries;
}

export async function loadSetup(dataDir: string): Promise<Setup> {
  const initial: Setup = { schemaVersion: 1, importDone: false, accountChecked: false, completed: false };
  try {
    const saved = JSON.parse(await readFile(join(dataDir, 'setup.json'), 'utf8')) as Setup;
    if (saved.schemaVersion === 1) return { ...initial, ...saved };
  } catch {
    // 파일이 없거나 깨졌으면 실행 기록으로 다시 정한다. 잘못 정해도 메일은 중복 저장되지 않는다.
  }
  // 이 파일이 생기기 전에 전체 수집을 끝낸 사용자는 안내를 다시 하지 않는다.
  const log = await readLog(dataDir);
  const finished = (kind: string) => log.some((e) => e['kind'] === kind && e['ok'] === true && e['more'] === false);
  const imported = finished('import');
  return {
    ...initial,
    ...(imported && { mode: 'verify' as const, importDone: true }),
    accountChecked: log.some((e) => e['kind'] === 'sync' && e['ok'] === true),
    completed: finished('sync'),
  };
}

export async function saveSetup(dataDir: string, patch: Partial<Setup>): Promise<Setup> {
  const next = { ...(await loadSetup(dataDir)), ...patch };
  await writeAtomic(join(dataDir, 'setup.json'), JSON.stringify(next, null, 1));
  return next;
}

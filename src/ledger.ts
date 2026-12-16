/**
 * 저장했던 메일의 기록. 폴더가 없는데 기록에 있으면 사용자가 지운 것으로 보고 다시 저장하지 않는다.
 * 데이터 폴더에 보관 폴더별로 두며, 식별값과 연-월만 남긴다.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { storedByKey, writeAtomic, type Location } from './store.ts';

export interface Entry {
  /** 메일함 폴더(보관 폴더 기준, '/'로 구분) */
  box: string;
  key: string;
  month: string;
}

export const ledgerPath = (dataDir: string, archiveDir: string): string =>
  join(dataDir, 'stored', `${createHash('sha256').update(resolve(archiveDir).toLowerCase()).digest('hex').slice(0, 12)}.jsonl`);

const id = (box: string, key: string) => `${box}\n${key}`;
const boxOf = (location: Location) => location.segments.slice(0, -1).join('/');
const monthOf = (location: Location) => location.segments.at(-1)!;

/** 보관 폴더의 모든 메일함에 지금 있는 메일 */
export async function allStored(archiveDir: string): Promise<Map<string, Location>> {
  const found = new Map<string, Location>();
  async function walk(segments: string[]): Promise<void> {
    const entries = await readdir(join(archiveDir, ...segments), { withFileTypes: true }).catch(() => []);
    const folders = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));
    if (segments.length && folders.some((e) => /^\d{4}-\d{2}$/.test(e.name))) {
      for (const [key, location] of await storedByKey(archiveDir, segments)) found.set(id(segments.join('/'), key), location);
    }
    // 월 폴더와 메일 폴더 아래로는 내려가지 않는다. 하위 메일함만 더 찾는다.
    for (const folder of folders) if (!/^\d{4}-\d{2}$/.test(folder.name)) await walk([...segments, folder.name]);
  }
  await walk([]);
  return found;
}

export async function openLedger(dataDir: string, archiveDir: string) {
  const path = ledgerPath(dataDir, archiveDir);
  const entries = new Map<string, Entry>();
  if (existsSync(path)) {
    for (const line of (await readFile(path, 'utf8')).split('\n')) {
      try {
        const entry = JSON.parse(line) as Entry;
        entries.set(id(entry.box, entry.key), entry);
      } catch {
        // 빈 줄이나 쓰다가 끊긴 줄
      }
    }
  }
  const text = (list: Iterable<Entry>) => [...list].map((e) => `${JSON.stringify(e)}\n`).join('');

  async function add(list: { location: Location; key: string }[]): Promise<void> {
    const fresh = list
      .map(({ location, key }) => ({ box: boxOf(location), key, month: monthOf(location) }))
      .filter((e) => !entries.has(id(e.box, e.key)));
    if (!fresh.length) return;
    for (const e of fresh) entries.set(id(e.box, e.key), e);
    await mkdir(join(dataDir, 'stored'), { recursive: true });
    await appendFile(path, text(fresh));
  }

  return {
    add,
    has: (segments: string[], key: string): boolean => entries.has(id(segments.join('/'), key)),
    /** 지금 있는 메일을 기록에 더한다. 기록이 생기기 전에 저장한 메일을 위한 것. */
    record: (stored: Map<string, Location>) => add([...stored].map(([k, location]) => ({ location, key: k.split('\n').at(-1)! }))),
    /** 기록에는 있는데 폴더가 없는 메일 */
    async removed(): Promise<Entry[]> {
      const present = await allStored(archiveDir);
      return [...entries].filter(([k]) => !present.has(k)).map(([, e]) => e);
    },
    async forget(list: Entry[]): Promise<void> {
      for (const e of list) entries.delete(id(e.box, e.key));
      if (entries.size) await writeAtomic(path, text(entries.values()));
      else await rm(path, { force: true });
    },
  };
}

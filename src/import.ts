/** 받아 둔 메일함 파일을 복제한 뒤, 복제본에서 메일을 저장한다. 원래 파일은 읽기만 한다. */
import { constants, existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, stat, utimes } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { openLedger } from './ledger.ts';
import { readMbox } from './mbox.ts';
import { addToIndex, headersOf, locate, mailKey, mailMeta, storedMails, storeMail, writeGuide, type Location } from './store.ts';
import { mailboxName, type Source } from './sources.ts';
import { errorKind, perMessage } from './sync.ts';

export interface ImportSummary {
  startedAt: string;
  finishedAt: string;
  mailbox: string;
  ok: boolean;
  collected: number;
  duplicates: number;
  /** 사용자가 지운 메일이라 건너뛴 수 */
  removed: number;
  /** 보관 시작일보다 앞이라 건너뛴 수 */
  excluded: number;
  failed: number;
  /** 크기 상한을 넘어 건너뛴 수 */
  tooLarge: number;
  files: number;
  /** 파일을 끝까지 읽지 않았음(통수 제한 또는 중지) */
  more: boolean;
  error?: string;
}

export interface ImportOptions {
  config: { archiveDir: string; emlDir: string | undefined; dataDir: string; maxMessageBytes: number; since?: Date | undefined };
  file: string;
  mailbox: string;
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: (progress: { stage: 'copy' | 'read'; done: number; total: number; summary: ImportSummary }) => void;
}

/** 같은 원본의 복제본이 있으면 다시 만들지 않는다. */
async function duplicateFile(file: string, dataDir: string): Promise<string> {
  const source = await stat(file);
  const target = join(dataDir, 'import', `${createHash('sha256').update(file).digest('hex').slice(0, 8)}_${basename(file)}`);
  const copy = existsSync(target) ? await stat(target) : undefined;
  if (copy?.size === source.size && Math.abs(copy.mtimeMs - source.mtimeMs) < 2000) return target;
  await mkdir(dirname(target), { recursive: true });
  await copyFile(file, target, constants.COPYFILE_FICLONE);
  await utimes(target, source.atime, source.mtime);
  return target;
}

function emptySummary(mailbox: string): ImportSummary {
  return { startedAt: new Date().toISOString(), finishedAt: '', mailbox, ok: false, collected: 0, duplicates: 0, removed: 0, excluded: 0, failed: 0, tooLarge: 0, files: 0, more: false };
}

/** 메일 하나를 저장하고 결과를 센다. 이 메일만의 문제는 실패로 세고 계속한다. */
async function save(config: ImportOptions['config'], mailbox: string, raw: Buffer, received: Date, summary: ImportSummary, stored: Map<string, Location>, ledger: Awaited<ReturnType<typeof openLedger>>): Promise<void> {
  try {
    const meta = await mailMeta(headersOf(raw), received);
    if (config.since && meta.date < config.since) {
      summary.excluded++;
      return;
    }
    const key = mailKey(meta.identity);
    let location = stored.get(key);
    if (location) summary.duplicates++;
    else {
      location = locate(config.archiveDir, mailbox, meta);
      if (ledger.has(location.segments.slice(0, -1), key)) {
        summary.removed++;
        return;
      }
      summary.files += await storeMail(config, location, mailbox, meta.date, raw);
      summary.collected++;
      stored.set(key, location);
    }
    await ledger.add([{ location, key }]);
    await addToIndex(config.archiveDir, location);
  } catch (err) {
    if (!perMessage(err)) throw err;
    summary.failed++;
  }
}

export async function importMbox({ config, file, mailbox, limit = Infinity, signal, onProgress }: ImportOptions): Promise<ImportSummary> {
  const summary = emptySummary(mailbox);
  try {
    onProgress?.({ stage: 'copy', done: 0, total: 0, summary });
    const copy = await duplicateFile(file, config.dataDir);
    const total = (await stat(copy)).size;
    await writeGuide(config.archiveDir);
    const stored = await storedMails(config.archiveDir, mailbox);
    const ledger = await openLedger(config.dataDir, config.archiveDir);
    await ledger.record(stored);
    for await (const message of readMbox(copy, config.maxMessageBytes)) {
      if (summary.collected >= limit || signal?.aborted) {
        summary.more = true;
        break;
      }
      if (!message.raw) summary.tooLarge++;
      else await save(config, mailbox, message.raw, message.received, summary, stored, ledger);
      onProgress?.({ stage: 'read', done: message.position, total, summary });
    }
    // 끝까지 처리한 복제본은 공간을 비운다. 다시 가져오면 새로 복제한다.
    if (!summary.more) await rm(copy, { force: true });
    summary.ok = true;
  } catch (err) {
    summary.error = errorKind(err);
  }
  summary.finishedAt = new Date().toISOString();
  return summary;
}

/** 폴더에 직접 든 .eml 파일을 저장한다. 파일은 읽기만 한다. */
export async function importEml({ config, file: folder, mailbox, limit = Infinity, signal, onProgress }: ImportOptions): Promise<ImportSummary> {
  const summary = emptySummary(mailbox);
  try {
    const entries = (await readdir(folder, { withFileTypes: true })).filter((e) => e.isFile() && /\.eml$/i.test(e.name));
    const files = await Promise.all(entries.map(async (e) => ({ path: join(folder, e.name), ...(await stat(join(folder, e.name))) })));
    const total = files.reduce((n, f) => n + f.size, 0);
    let done = 0;
    await writeGuide(config.archiveDir);
    const stored = await storedMails(config.archiveDir, mailbox);
    const ledger = await openLedger(config.dataDir, config.archiveDir);
    await ledger.record(stored);
    for (const f of files) {
      if (summary.collected >= limit || signal?.aborted) {
        summary.more = true;
        break;
      }
      if (f.size > config.maxMessageBytes) summary.tooLarge++;
      else await save(config, mailbox, await readFile(f.path), f.mtime, summary, stored, ledger);
      done += f.size;
      onProgress?.({ stage: 'read', done, total, summary });
    }
    summary.ok = true;
  } catch (err) {
    summary.error = errorKind(err);
  }
  summary.finishedAt = new Date().toISOString();
  return summary;
}

export type ImportItem = Pick<Source, 'path' | 'kind' | 'mailbox'>;

export interface BatchProgress {
  copying: boolean;
  /** 1부터 */
  index: number;
  count: number;
  mailbox: string;
  done: number;
  total: number;
  summary: ImportSummary;
}

/** 여러 메일함을 차례로 가져온다. 오류가 나면 거기서 멈춘다. */
export async function importAll(options: {
  config: ImportOptions['config'];
  items: ImportItem[];
  /** 메일함마다 새로 저장할 수 */
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
  onProgress?: (progress: BatchProgress) => void;
}): Promise<{ total: ImportSummary; results: ImportSummary[] }> {
  const { config, items, limit, signal, onProgress } = options;
  const total = emptySummary('');
  const results: ImportSummary[] = [];
  const add = (one: ImportSummary): ImportSummary => ({
    ...total,
    collected: total.collected + one.collected,
    duplicates: total.duplicates + one.duplicates,
    removed: total.removed + one.removed,
    excluded: total.excluded + one.excluded,
    failed: total.failed + one.failed,
    tooLarge: total.tooLarge + one.tooLarge,
    files: total.files + one.files,
    more: total.more || one.more,
  });
  for (const [i, item] of items.entries()) {
    if (signal?.aborted) {
      total.more = true;
      break;
    }
    const run = item.kind === 'eml' ? importEml : importMbox;
    const result = await run({
      config,
      file: item.path,
      mailbox: item.mailbox,
      limit,
      signal,
      onProgress: (p) =>
        onProgress?.({ copying: p.stage === 'copy', index: i + 1, count: items.length, mailbox: item.mailbox, done: p.done, total: p.total, summary: add(p.summary) }),
    });
    results.push(result);
    Object.assign(total, add(result));
    if (result.error) {
      total.error = result.error;
      break;
    }
  }
  total.ok = !total.error;
  total.finishedAt = new Date().toISOString();
  return { total, results };
}

/** Thunderbird 프로필에서 메일이 든 파일을 찾는다. 아무것도 바꾸지 않는다. */
export async function findThunderbirdMailboxes(appData = process.env['APPDATA']): Promise<Source[]> {
  if (!appData) return [];
  const profiles = join(appData, 'Thunderbird', 'Profiles');
  const found: Source[] = [];
  for (const profile of await readdir(profiles).catch(() => [])) {
    for (const store of ['ImapMail', 'Mail']) {
      const base = join(profiles, profile, store);
      for (const entry of await readdir(base, { recursive: true, withFileTypes: true }).catch(() => [])) {
        // 메일함 파일은 확장자가 없다. .msf, .dat, .sqlite는 색인이다.
        if (!entry.isFile() || /\.(msf|dat|sqlite|html|json)$/i.test(entry.name)) continue;
        const path = join(entry.parentPath, entry.name);
        const bytes = (await stat(path)).size;
        if (!bytes) continue;
        const [account = '', ...rest] = relative(base, path).split(sep);
        found.push({ path, kind: 'mbox', mailbox: mailboxName(rest), account, bytes });
      }
    }
  }
  return found.sort((a, b) => b.bytes - a.bytes);
}

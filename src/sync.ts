/** 새 메일을 골라 저장하고 어디까지 했는지 기록한다. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { openLedger } from './ledger.ts';
import { ImapError, type MailSource, type MessageInfo } from './imap.ts';
import { addToIndex, headersOf, localTime, locate, mailKey, mailMeta, storedMails, messageFinder, storeMail, writeAtomic, writeGuide, type Location, type MailMeta } from './store.ts';

const BATCH = 200;
/** 연결이 끊기면 다시 접속해 보는 횟수. 진전이 있으면 다시 센다. */
const MAX_RECONNECTS = 3;
const HEADER_FIELDS = ['messageId', 'date', 'sender', 'subject'] as const;
/** 빠른 시작에서 가져온 메일의 마지막 날짜보다 이만큼 앞부터 확인한다. */
export const RECENT_MARGIN_DAYS = 7;
export const MAX_ATTEMPTS = 5;
export const SCHEMA_VERSION = 2;
/** 저장소 전체의 문제라 다음 메일도 실패할 오류 */
const FATAL_CODES = new Set(['ENOSPC', 'EROFS', 'EACCES', 'EPERM', 'ENOENT', 'EMFILE']);

export interface Failure {
  uid: number;
  attempts: number;
  error: string;
}

export interface MailboxState {
  uidValidity: string;
  lastUid: number;
  failed: Failure[];
}

export interface SyncState {
  schemaVersion: number;
  mailboxes: Record<string, MailboxState>;
}

export interface MailboxResult {
  checked: number;
  collected: number;
  duplicates: number;
  failed: number;
}

export interface RunSummary {
  mailboxes: Record<string, MailboxResult>;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  collected: number;
  duplicates: number;
  /** 사용자가 지운 메일이라 건너뛴 수 */
  removed: number;
  /** 보관 시작일보다 앞이라 건너뛴 수 */
  excluded: number;
  failed: number;
  held: number;
  gone: number;
  /** 헤더만으로는 못 알아봐 내려받은 뒤에야 저장한 메일임을 안 수. 많으면 느려진다. */
  redownloaded: number;
  /** redownloaded의 원인. 서버 머리 정보가 원문과 달랐던 항목별 수(값은 남기지 않는다). */
  headerDiffers: Record<string, number>;
  files: number;
  more: boolean;
  events: string[];
  error?: string;
}

export interface SyncOptions {
  config: Pick<Config, 'mailboxes' | 'archiveDir' | 'emlDir' | 'dataDir' | 'maxMessageBytes' | 'since'>;
  openSource: () => Promise<MailSource>;
  /** 이번 실행에서 새로 저장할 메일 수 */
  limit?: number | undefined;
  /** 처음 여는 메일함에서 저장한 메일이 있으면 그 마지막 날짜 무렵부터만 확인한다(빠른 시작). */
  recent?: boolean | undefined;
  /** 기록한 위치를 무시하고 처음부터 확인한다(전체 검증). */
  full?: boolean | undefined;
  signal?: AbortSignal | undefined;
  /** 다시 접속하기 전에 기다리는 시간의 단위 */
  retryDelayMs?: number | undefined;
  onProgress?: (progress: Progress) => void;
}

export interface Progress {
  mailbox: string;
  done: number;
  total: number;
  summary: RunSummary;
}

export class StateError extends Error {
  readonly kind: string;
  constructor(kind: string) {
    super(kind);
    this.kind = kind;
  }
}

export async function loadState(path: string): Promise<SyncState> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: SCHEMA_VERSION, mailboxes: {} };
    throw err;
  }
  let state: SyncState;
  try {
    state = JSON.parse(text) as SyncState;
  } catch {
    // 조용히 초기화하지 않는다. 사용자가 파일을 확인한 뒤 복구한다.
    throw new StateError('state_unreadable');
  }
  if (state?.schemaVersion !== SCHEMA_VERSION || typeof state.mailboxes !== 'object') throw new StateError('state_schema_unsupported');
  return state;
}

export const errorKind = (err: unknown): string => {
  if (err instanceof ImapError || err instanceof StateError) return err.kind;
  const code = (err as NodeJS.ErrnoException)?.code;
  return code ? `file_${code.toLowerCase()}` : 'internal_error';
};

/** 이 메일만의 문제면 true. 연결이나 디스크 문제면 실행을 멈춘다. */
export const perMessage = (err: unknown): boolean =>
  err instanceof ImapError ? err.perMessage : !FATAL_CODES.has((err as NodeJS.ErrnoException)?.code ?? '');

/** 저장한 메일의 가장 최근 날짜에서 여유를 뺀 날. 저장한 메일이 없으면 undefined. */
function recentStart(stored: Map<string, Location>): Date | undefined {
  // 메일의 날짜가 미래로 잘못 적힌 것은 기준으로 쓰지 않는다.
  const today = localTime(new Date()).day;
  let newest = '';
  for (const { name } of stored.values()) {
    const day = name.slice(0, 10);
    if (day > newest && day <= today) newest = day;
  }
  if (!newest) return undefined;
  const since = new Date(`${newest}T00:00:00`);
  since.setDate(since.getDate() - RECENT_MARGIN_DAYS);
  return since;
}

export async function sync({ config, openSource, limit = Infinity, recent, full, signal, onProgress, retryDelayMs = 5000 }: SyncOptions): Promise<RunSummary> {
  const summary: RunSummary = {
    startedAt: new Date().toISOString(),
    finishedAt: '',
    ok: false,
    collected: 0,
    duplicates: 0,
    removed: 0,
    excluded: 0,
    failed: 0,
    held: 0,
    gone: 0,
    redownloaded: 0,
    headerDiffers: {},
    files: 0,
    more: false,
    events: [],
    mailboxes: {},
  };
  const statePath = join(config.dataDir, 'state.json');
  let state: SyncState | undefined;
  let source: MailSource | undefined;
  let ledger: Awaited<ReturnType<typeof openLedger>> | undefined;
  const restarted = new Set<string>();

  /** 서버에서 본문을 내려받았으면 true */
  async function store(mailbox: string, m: MessageInfo, stored: Map<string, Location>, byMessageId: (meta: MailMeta) => Promise<Location | undefined>): Promise<boolean> {
    const duplicate = async (location: Location, key: string) => {
      summary.duplicates++;
      await ledger!.add([{ location, key }]);
      await addToIndex(config.archiveDir, location);
    };
    /** 저장하지 않을 메일이면 세고 true */
    const skip = (meta: MailMeta): boolean => {
      if (config.since && meta.date < config.since) summary.excluded++;
      else if (!stored.has(mailKey(meta.identity)) && ledger!.has(locate(config.archiveDir, mailbox, meta).segments.slice(0, -1), mailKey(meta.identity))) summary.removed++;
      else return false;
      return true;
    };
    const guess = await mailMeta(m.headers, m.internalDate);
    if (skip(guess)) return false;
    const known = stored.get(mailKey(guess.identity)) ?? (await byMessageId(guess));
    if (known) {
      await duplicate(known, known.name.slice(-10));
      return false;
    }
    if (m.size > config.maxMessageBytes) throw new ImapError('too_large', true);
    const chunks: Uint8Array[] = [];
    for await (const chunk of source!.read(m.uid)) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    // 잘린 사본을 저장하면 다음 실행이 끝난 메일로 본다.
    if (raw.length < m.size) throw new ImapError('size_mismatch', true);
    // 가져오기와 같은 방식으로, 내려받은 원문에서 식별값을 다시 정한다.
    const meta = await mailMeta(headersOf(raw), m.internalDate);
    if (skip(meta)) return true;
    const key = mailKey(meta.identity);
    const again = stored.get(key);
    if (again) {
      summary.redownloaded++;
      for (const field of HEADER_FIELDS) {
        if (String(guess[field]) !== String(meta[field])) summary.headerDiffers[field] = (summary.headerDiffers[field] ?? 0) + 1;
      }
      await duplicate(again, key);
    } else {
      const location = locate(config.archiveDir, mailbox, meta);
      summary.files += await storeMail(config, location, mailbox, meta.date, raw);
      summary.collected++;
      stored.set(key, location);
      await ledger!.add([{ location, key }]);
      await addToIndex(config.archiveDir, location);
    }
    return true;
  }

  async function syncMailbox(path: string): Promise<void> {
    const { uidValidity } = await source!.open(path);
    const stored = await storedMails(config.archiveDir, path);
    const saveState = () => writeAtomic(statePath, JSON.stringify(state, null, 1));
    let box = state!.mailboxes[path];
    if (box && box.uidValidity !== uidValidity) summary.events.push(`uidvalidity_changed:${path}`);
    const fresh = !box || box.uidValidity !== uidValidity;
    const restart = full && !restarted.has(path);
    restarted.add(path);
    if (!box || fresh || restart) box = state!.mailboxes[path] = { uidValidity, lastUid: 0, failed: [] };
    const since = fresh && recent && !full ? recentStart(stored) : undefined;
    if (since) {
      const [first] = await source!.uidsSince(since);
      box.lastUid = first ? first - 1 : ((await source!.uidsAfter(0)).at(-1) ?? 0);
      summary.events.push(`recent_only:${path}`);
      await saveState();
    }

    const retry = box.failed.filter((f) => f.attempts < MAX_ATTEMPTS).map((f) => f.uid);
    const queue = [...retry, ...(await source!.uidsAfter(box.lastUid))];
    const done = (uid: number) => {
      box.failed = box.failed.filter((f) => f.uid !== uid);
      box.lastUid = Math.max(box.lastUid, uid);
    };

    const total = queue.length;
    let processed = 0;
    await ledger!.record(stored);
    const byMessageId = messageFinder(config.archiveDir, stored);
    const before = { collected: summary.collected, duplicates: summary.duplicates, failed: summary.failed };
    const earlier = summary.mailboxes[path] ?? { checked: 0, collected: 0, duplicates: 0, failed: 0 };
    const count = () =>
      (summary.mailboxes[path] = {
        checked: earlier.checked + processed,
        collected: earlier.collected + summary.collected - before.collected,
        duplicates: earlier.duplicates + summary.duplicates - before.duplicates,
        failed: earlier.failed + summary.failed - before.failed,
      });
    count();
    while (queue.length) {
      const uids = queue.splice(0, BATCH);
      const byUid = new Map((await source!.info(uids)).map((m) => [m.uid, m]));
      for (const uid of uids) {
        if (summary.collected >= limit || signal?.aborted) {
          summary.more = true;
          return;
        }
        const m = byUid.get(uid);
        let downloaded = false;
        if (!m) {
          // 조회 사이에 삭제·이동된 메일
          summary.gone++;
          done(uid);
        } else {
          try {
            downloaded = await store(path, m, stored, byMessageId);
            done(uid);
          } catch (err) {
            if (!perMessage(err)) throw err;
            const kind = errorKind(err);
            const previous = box.failed.find((f) => f.uid === uid);
            const attempts = kind === 'too_large' ? MAX_ATTEMPTS : (previous?.attempts ?? 0) + 1;
            done(uid);
            if (kind === 'message_gone') summary.gone++;
            else {
              box.failed.push({ uid, attempts, error: kind });
              summary.failed++;
            }
          }
        }
        // 이미 저장한 메일은 다시 확인해도 싸므로 묶음 끝에서만 위치를 기록한다.
        if (downloaded) await saveState();
        ++processed;
        count();
        onProgress?.({ mailbox: path, done: processed, total, summary });
      }
      await saveState();
    }
  }

  /** 서버 연결이 끊긴 오류면 다시 접속해 그 메일함을 이어간다. */
  async function syncWithReconnect(path: string): Promise<void> {
    let attempts = 0;
    let reached = 0;
    while (true) {
      try {
        if (!source) source = await openSource();
        return await syncMailbox(path);
      } catch (err) {
        const lost = err instanceof ImapError && !err.perMessage && err.kind !== 'imap_auth_failed';
        const progress = summary.collected + summary.duplicates;
        if (progress > reached) attempts = 0;
        reached = progress;
        if (!lost || signal?.aborted || ++attempts > MAX_RECONNECTS) throw err;
        await source?.close();
        source = undefined;
        if (!summary.events.includes('reconnected')) summary.events.push('reconnected');
        await new Promise((r) => setTimeout(r, attempts * retryDelayMs));
      }
    }
  }

  try {
    state = await loadState(statePath);
    ledger = await openLedger(config.dataDir, config.archiveDir);
    source = await openSource();
    let targets = config.mailboxes;
    if (!targets.length) {
      const all = await source.listMailboxes();
      targets = all.filter((m) => m.path.toUpperCase() === 'INBOX' || m.specialUse === '\\Sent').map((m) => m.path);
      if (!all.some((m) => m.specialUse === '\\Sent')) summary.events.push('sent_mailbox_not_found');
    }
    await writeGuide(config.archiveDir);
    for (const path of targets) if (!signal?.aborted) await syncWithReconnect(path);
    // 한 메일함의 오류로 새 메일함 상태가 빠지지 않게 마지막에도 저장한다.
    await writeAtomic(statePath, JSON.stringify(state, null, 1));
    summary.ok = true;
  } catch (err) {
    summary.error = errorKind(err);
  } finally {
    await source?.close();
  }

  summary.held = Object.values(state?.mailboxes ?? {}).reduce((n, box) => n + box.failed.filter((f) => f.attempts >= MAX_ATTEMPTS).length, 0);
  summary.finishedAt = new Date().toISOString();
  return summary;
}

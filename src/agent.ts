/** 명령줄(에이전트·스크립트) 진입점의 본체: 상태 조회와 화면 없는 새 메일 수집. 규격은 docs/agent-interface.md. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, readConfig, readPaths } from './config.ts';
import { connectImap, ImapError } from './imap.ts';
import { readJob, startJob, type JobInfo } from './job.ts';
import { acquireLock } from './lock.ts';
import { ARCHIVE_MISSING, failureMessage, FIRST_SYNC_INCOMPLETE, missingSetupMessage, OPEN_SCREEN } from './messages.ts';
import { loadSetup, readLog, saveSetup, writeLog } from './setup.ts';
import { readSettings } from './settings.ts';
import { errorKind, sync, type RunSummary } from './sync.ts';

export const AGENT_SCHEMA = 1;
export const TOOL = 'wmail-archive';
/** 이 규격 번호의 출력을 지금 낼 수 있는 번호들. 올릴 때의 유지 기간은 docs/agent-interface.md의 호환 정책. */
export const SUPPORTED_SCHEMAS: readonly number[] = [AGENT_SCHEMA];
/** 출력을 읽는 쪽이 항목 유무로 추측하지 않고 판단하는 기능 이름. 기능을 빼거나 뜻을 바꾸면 규격 번호를 올린다. */
export const CAPABILITIES = ['status', 'sync', 'sync_full', 'sync_limit', 'job', 'log_file', 'precautions', 'needs_user_kind'] as const;
export const EXIT = { ok: 0, failed: 1, config: 2, notReady: 3 } as const;

export const NEEDS_USER_KINDS = ['login', 'enter', 'password', 'approve', 'other'] as const;

export interface NeedsUser {
  /** 안정적인 영문 종류 코드 */
  code: string;
  /** 사용자가 해야 할 행동의 종류 */
  kind: (typeof NEEDS_USER_KINDS)[number];
  message: string;
  /** 이 상태가 시작된 시각(ISO 8601, UTC). 모르면 null */
  since: string | null;
}

export interface Precaution {
  step: string;
  message: string;
  /** true면 사용자가 시작 전에 동의해야 한다 */
  consent: boolean;
}

/** 수집 전에 사용자에게 알려 둘 점. 동의가 필요한 것은 없다. */
const PRECAUTIONS: Precaution[] = [{ step: 'sync', message: '메일 서버는 읽기만 합니다. 읽음 표시와 서버의 메일은 바뀌지 않습니다.', consent: false }];

export interface AgentStatus {
  schema: typeof AGENT_SCHEMA;
  tool: typeof TOOL;
  version: string;
  capabilities: readonly string[];
  configured: boolean;
  /** 에이전트가 먼저 읽을 파일 */
  entry: string | null;
  archive_dir: string | null;
  archive_exists: boolean;
  /** 데이터를 마지막으로 최신화(성공)한 시각(ISO 8601, UTC). 없으면 null */
  last_success_at: string | null;
  last_run: { at: string; ok: boolean; error: string | null; collected: number; more: boolean } | null;
  /** 가장 최근 수집의 진행 상태(끝난 것 포함). 수집한 적이 없으면 null */
  job: JobInfo | null;
  /** 그 수집의 텍스트 기록 경로. 없으면 null */
  log_file: string | null;
  precautions: Precaution[];
  needs_user: NeedsUser[];
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

export async function collectStatus(root: string, version: string, envFile = join(root, '.env')): Promise<AgentStatus> {
  const settings = await readSettings(envFile);
  const status: AgentStatus = {
    schema: AGENT_SCHEMA,
    tool: TOOL,
    version,
    capabilities: CAPABILITIES,
    configured: false,
    entry: null,
    archive_dir: null,
    archive_exists: false,
    last_success_at: null,
    last_run: null,
    job: null,
    log_file: null,
    precautions: PRECAUTIONS,
    needs_user: [],
  };
  const imapReady = Boolean(settings.IMAP_HOST && settings.IMAP_USER && settings.IMAP_PASSWORD);
  const missing = missingSetupMessage({ folder: !settings.ARCHIVE_DIR, account: !imapReady });
  if (missing) status.needs_user.push({ code: 'not_configured', kind: 'enter', message: missing, since: null });
  if (!settings.ARCHIVE_DIR) return status;
  let paths: ReturnType<typeof readPaths>;
  try {
    paths = readPaths(settings, root);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    status.needs_user.push({ code: 'not_configured', kind: 'enter', message: `설정에 문제가 있습니다. ${err.message} ${OPEN_SCREEN} 설정 탭에서 고치세요.`, since: null });
    return status;
  }
  status.archive_dir = paths.archiveDir;
  status.archive_exists = existsSync(paths.archiveDir);
  status.entry = status.archive_exists ? join(paths.archiveDir, 'README.md') : null;
  status.configured = imapReady;
  if (!status.archive_exists) status.needs_user.push({ code: 'archive_missing', kind: 'other', message: ARCHIVE_MISSING, since: null });

  const log = await readLog(paths.dataDir);
  const last = log.find((e) => e['kind'] === 'sync');
  const lastOk = log.find((e) => e['kind'] === 'sync' && e['ok'] === true);
  status.last_success_at = text(lastOk?.['finishedAt']);
  if (last) {
    status.last_run = {
      at: text(last['finishedAt']) ?? text(last['startedAt']) ?? '',
      ok: last['ok'] === true,
      error: text(last['error']),
      collected: Number(last['collected'] ?? 0),
      more: last['more'] === true,
    };
    if (!status.last_run.ok) {
      const kind = status.last_run.error === 'imap_auth_failed' ? 'password' : 'other';
      status.needs_user.push({ code: 'last_run_failed', kind, message: failureMessage(status.last_run.error), since: status.last_run.at || null });
    }
  }
  status.job = await readJob(paths.dataDir);
  status.log_file = status.job?.log_file ?? null;
  if (!(await loadSetup(paths.dataDir)).completed) {
    status.needs_user.push({ code: 'first_sync_incomplete', kind: 'other', message: FIRST_SYNC_INCOMPLETE, since: null });
  }
  return status;
}

export interface SyncCommandOptions {
  full?: boolean;
  limit?: number | undefined;
  onProgress?: (line: string) => void;
}

export interface SyncCommandResult {
  exit: number;
  /** 실행하지 못했을 때의 종류 코드 */
  error: string | null;
  message: string;
  summary: RunSummary | null;
  /** 이 실행의 진행 상태(시작하지 못했으면 null) */
  job: JobInfo | null;
}

/** 설정대로 새 메일을 수집한다. 화면과 같은 코드·잠금·기록을 쓴다. */
export async function runSync(root: string, options: SyncCommandOptions = {}, envFile = join(root, '.env'), signal?: AbortSignal): Promise<SyncCommandResult> {
  const fail = (exit: number, error: string, message: string): SyncCommandResult => ({ exit, error, message, summary: null, job: null });
  const settings = await readSettings(envFile);
  const missing = missingSetupMessage({ folder: !settings.ARCHIVE_DIR, account: !(settings.IMAP_HOST && settings.IMAP_USER && settings.IMAP_PASSWORD) });
  if (missing) return fail(EXIT.notReady, 'not_configured', missing);
  let config;
  try {
    config = readConfig(settings, root);
  } catch (err) {
    if (err instanceof ConfigError) return fail(EXIT.config, 'not_configured', err.message);
    throw err;
  }
  if (!existsSync(config.archiveDir)) return fail(EXIT.notReady, 'archive_missing', ARCHIVE_MISSING);
  const setup = await loadSetup(config.dataDir);
  if (!setup.completed) return fail(EXIT.notReady, 'first_sync_incomplete', FIRST_SYNC_INCOMPLETE);
  const release = await acquireLock(config.dataDir);
  if (!release) return fail(EXIT.notReady, 'busy', '다른 창에서 실행 중인 작업이 있습니다.');
  const tracker = await startJob(config.dataDir);
  try {
    const summary = await sync({
      config,
      limit: options.limit,
      full: options.full === true,
      signal,
      openSource: () => connectImap(config.imap),
      onProgress: (p) => {
        tracker.onProgress(p);
        options.onProgress?.(`${p.mailbox}: ${p.done}/${p.total}`);
      },
    });
    await writeLog(config.dataDir, { kind: 'sync', ...summary });
    if (summary.ok && !summary.more) await saveSetup(config.dataDir, { completed: true });
    const job = await tracker.finish({ summary, aborted: signal?.aborted === true });
    return { exit: summary.ok ? EXIT.ok : EXIT.failed, error: summary.error ?? null, message: summary.ok ? '완료' : failureMessage(summary.error), summary, job };
  } catch (err) {
    const kind = err instanceof ImapError ? err.kind : errorKind(err);
    const job = await tracker.finish({ error: kind });
    return { ...fail(EXIT.failed, kind, failureMessage(kind)), job };
  } finally {
    await release();
  }
}

/** `sync --json`으로 내는 값. */
export function syncReport(result: SyncCommandResult) {
  return { schema: AGENT_SCHEMA, ok: result.exit === EXIT.ok, error: result.error, message: result.message, summary: result.summary, job: result.job };
}

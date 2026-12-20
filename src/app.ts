/** 로컬 화면의 HTTP API. 127.0.0.1에서만 받고, 한 번에 작업 하나를 실행한다. */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { checkSettings, normalize, unquote } from './check.ts';
import { ConfigError, readConfig, readPaths, sinceOf } from './config.ts';
import { connectImap, ImapError } from './imap.ts';
import { findThunderbirdMailboxes, importAll, type ImportItem } from './import.ts';
import { allStored, ledgerPath, openLedger } from './ledger.ts';
import { startJob } from './job.ts';
import { ERRORS, IMAP_FALLBACK } from './messages.ts';
import { acquireLock } from './lock.ts';
import { loadSetup, readLog, saveSetup, SETUP_MODES, writeLog, type Setup, type SetupMode } from './setup.ts';
import { KEYS, readSettings, writeSettings, type Settings } from './settings.ts';
import { scanPath } from './sources.ts';
import { errorKind, sync } from './sync.ts';

export const APP_ID = 'wmail-archive';

interface Job {
  kind: 'sync' | 'import';
  running: boolean;
  /** 진행 중인 메일함 */
  stage: string;
  copying?: boolean;
  /** 여러 메일함 가져오기의 순서 */
  index?: number;
  count?: number;
  done: number;
  total: number;
  summary?: object;
  error?: string;
}

export type AppServer = Server & {
  /** 실행 중인 작업을 중지시키고 끝나기(잠금·진행 기록 정리)를 기다린다. 종료 전에 부른다. */
  stopJob: () => Promise<void>;
};

export function createApp(root: string, envFile = join(root, '.env')): AppServer {
  const token = randomBytes(24).toString('hex');
  let job: Job | undefined;
  let abort: AbortController | undefined;
  let jobDone: Promise<void> = Promise.resolve();

  const load = async () => readSettings(envFile);
  const paths = (settings: Settings) => ({
    ...readPaths(settings, root),
    maxMessageBytes: Number(settings.MAX_MESSAGE_MB || 100) * 1024 * 1024,
    since: sinceOf(settings.KEEP_SINCE),
  });

  /** 지금 있는 메일을 기록해, 이후에 지운 것을 알 수 있게 한다. */
  async function ledgerOf(config: { archiveDir: string; dataDir: string }) {
    const ledger = await openLedger(config.dataDir, config.archiveDir);
    await ledger.record(await allStored(config.archiveDir));
    return ledger;
  }
  void load()
    .then((settings) => (settings.ARCHIVE_DIR ? ledgerOf(paths(settings)) : undefined))
    .catch(() => {});

  /** 지운 메일의 목록 줄과, 원하면 원본 .eml을 없앤다. */
  async function tidy(config: { archiveDir: string; emlDir: string | undefined }, removed: { box: string; key: string; month: string }[], eml: boolean) {
    // 드라이브가 빠진 상태를 '모두 지움'으로 보고 원본까지 지우지 않는다.
    if (!existsSync(config.archiveDir)) throw new ConfigError('보관 폴더를 찾을 수 없습니다.');
    const folders = new Map<string, typeof removed>();
    for (const entry of removed) folders.set(`${entry.box}/${entry.month}`, [...(folders.get(`${entry.box}/${entry.month}`) ?? []), entry]);
    let files = 0;
    for (const [folder, list] of folders) {
      const index = join(config.archiveDir, ...folder.split('/'), '목록.md');
      if (existsSync(index)) {
        const kept = (await readFile(index, 'utf8')).split('\n').filter((line) => !list.some((e) => line.includes(`_${e.key}/`)));
        await writeFile(index, kept.join('\n'));
      }
      if (!eml || !config.emlDir) continue;
      const dir = join(config.emlDir, ...folder.split('/'));
      for (const name of await readdir(dir).catch(() => [])) {
        if (list.some((e) => name.endsWith(`_${e.key}.eml`))) {
          await rm(join(dir, name), { force: true });
          files++;
        }
      }
    }
    return { emails: files };
  }

  const formOf = (body: Record<string, unknown>, current: Settings): Settings => {
    const next: Settings = {};
    for (const key of KEYS) {
      const value = typeof body[key] === 'string' ? (body[key] as string) : '';
      next[key] = key === 'IMAP_PASSWORD' ? value || current[key] || '' : value.trim();
    }
    return normalize(next);
  };

  /** 폴더를 정하기 전에도 고른 시작 방식은 기억한다. */
  const dataDirOf = (settings: Settings) => resolve(root, settings.DATA_DIR || 'data');

  /** 작업을 시작만 하고 돌아온다. 진행은 /api/status로 본다. */
  async function start(kind: Job['kind'], dataDir: string, run: (job: Job, signal: AbortSignal) => Promise<{ summary: { error?: string }; entries: object[] }>) {
    if (job?.running) throw new ConfigError('이미 실행 중인 작업이 있습니다.');
    const current: Job = (job = { kind, running: true, stage: '', done: 0, total: 0 });
    abort = new AbortController();
    let release: (() => Promise<void>) | undefined;
    try {
      release = await acquireLock(dataDir);
    } finally {
      if (!release) current.running = false;
    }
    if (!release) throw new ConfigError('다른 창에서 실행 중인 작업이 있습니다.');

    jobDone = (async () => {
      try {
        const { summary, entries } = await run(current, abort!.signal);
        current.summary = summary;
        if (summary.error) current.error = summary.error;
        for (const entry of entries) await writeLog(dataDir, { kind, ...entry });
      } catch (err) {
        current.error = errorKind(err);
      } finally {
        await release();
        current.running = false;
      }
    })();
  }

  const limitOf = (value: unknown): number | undefined => {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) throw new ConfigError('가져올 통수는 1 이상의 정수여야 합니다.');
    return n;
  };

  const routes: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
    'GET /api/settings': async () => {
      const { IMAP_PASSWORD, ...rest } = await load();
      return { settings: rest, hasPassword: Boolean(IMAP_PASSWORD) };
    },

    'POST /api/validate': async (body) => ({ checks: await checkSettings(formOf(body, await load()), root) }),

    'POST /api/settings': async (body) => {
      const current = await load();
      const next = formOf(body, current);
      const checks = await checkSettings(next, root);
      const failed = checks.find((c) => c.level === 'error');
      if (failed) throw new ConfigError(failed.message);
      paths(next);
      await writeSettings(envFile, next);
      // 보관 폴더를 옮겼으면(새 위치에 메일이 있으면) 삭제 기록도 따라간다.
      if (current.ARCHIVE_DIR && next.ARCHIVE_DIR !== current.ARCHIVE_DIR) {
        const [from, to] = [paths(current), paths(next)];
        const [old, moved] = [ledgerPath(from.dataDir, from.archiveDir), ledgerPath(to.dataDir, to.archiveDir)];
        if (existsSync(old) && !existsSync(moved) && (await allStored(to.archiveDir)).size) {
          await mkdir(join(to.dataDir, 'stored'), { recursive: true });
          await copyFile(old, moved);
        }
      }
      // 계정이 바뀌면 접속 확인을 다시 한다.
      const changed = (['IMAP_HOST', 'IMAP_USER', 'IMAP_PASSWORD'] as const).some((k) => (current[k] ?? '') !== (next[k] ?? ''));
      const before = await loadSetup(dataDirOf(current));
      await saveSetup(dataDirOf(next), { ...before, accountChecked: before.accountChecked && !changed });
      return { saved: true, checks };
    },

    'GET /api/overview': async () => {
      const settings = await load();
      const setup = await loadSetup(dataDirOf(settings));
      const imapReady = Boolean(settings.IMAP_HOST && settings.IMAP_USER && settings.IMAP_PASSWORD);
      if (!settings.ARCHIVE_DIR) return { configured: false, imapReady, setup };
      const { archiveDir, dataDir } = paths(settings);
      return {
        configured: true,
        imapReady,
        setup,
        archiveDir,
        user: settings.IMAP_USER ?? '',
        host: settings.IMAP_HOST ?? '',
        mailboxes: settings.MAILBOXES ?? '',
        lastSync: (await readLog(dataDir)).find((e) => e['kind'] === 'sync') ?? null,
      };
    },

    'POST /api/setup': async (body) => {
      const patch: Partial<Setup> = {};
      if (body['mode'] !== undefined) {
        if (!SETUP_MODES.includes(body['mode'] as SetupMode)) throw new ConfigError('시작 방식을 다시 고르세요.');
        patch.mode = body['mode'] as SetupMode;
        patch.completed = false;
      }
      if (body['importDone'] === true) patch.importDone = true;
      return { setup: await saveSetup(dataDirOf(await load()), patch) };
    },

    'GET /api/removed': async () => {
      const config = paths(await load());
      return { count: (await (await ledgerOf(config)).removed()).length, hasEml: Boolean(config.emlDir) };
    },

    'POST /api/tidy': async (body) => {
      if (job?.running) throw new ConfigError('작업이 끝난 뒤에 정리하세요.');
      const config = paths(await load());
      return tidy(config, await (await ledgerOf(config)).removed(), body['eml'] === true);
    },

    'POST /api/restore': async () => {
      if (job?.running) throw new ConfigError('작업이 끝난 뒤에 다시 받으세요.');
      const ledger = await ledgerOf(paths(await load()));
      const removed = await ledger.removed();
      await ledger.forget(removed);
      return { count: removed.length };
    },

    'POST /api/check': async () => {
      const settings = await load();
      const config = readConfig(settings, root);
      const source = await connectImap(config.imap);
      try {
        await saveSetup(config.dataDir, { accountChecked: true });
        const mailboxes = await source.listMailboxes();
        const paths = new Set(mailboxes.map((m) => m.path));
        return { mailboxes, missing: config.mailboxes.filter((m) => !paths.has(m)) };
      } finally {
        await source.close();
      }
    },

    'GET /api/thunderbird': async () => ({ sources: await findThunderbirdMailboxes() }),

    'POST /api/scan': async (body) => {
      const path = unquote(String(body['path'] ?? ''));
      if (!path) throw new ConfigError('파일이나 폴더의 경로를 입력하세요.');
      return { sources: await scanPath(path) };
    },

    'POST /api/sync': async (body) => {
      const config = readConfig(await load(), root);
      const limit = limitOf(body['limit']);
      const setup = await loadSetup(config.dataDir);
      const recent = !setup.completed && setup.mode === 'quick';
      const full = body['full'] === true;
      await start('sync', config.dataDir, async (current, signal) => {
        const tracker = await startJob(config.dataDir);
        let summary;
        try {
          summary = await sync({
            config,
            limit,
            recent,
            full,
            signal,
            openSource: () => connectImap(config.imap),
            onProgress: (p) => {
              tracker.onProgress(p);
              Object.assign(current, { stage: p.mailbox, done: p.done, total: p.total, summary: p.summary });
            },
          });
        } catch (err) {
          await tracker.finish({ error: errorKind(err) });
          throw err;
        }
        await tracker.finish({ summary, aborted: signal.aborted });
        if (summary.ok && !summary.more) await saveSetup(config.dataDir, { completed: true });
        return { summary, entries: [summary] };
      });
      return { started: true };
    },

    'POST /api/import': async (body) => {
      const config = paths(await load());
      const limit = limitOf(body['limit']);
      const items = (Array.isArray(body['items']) ? (body['items'] as Partial<ImportItem>[]) : []).map((i): ImportItem => ({
        path: unquote(String(i.path ?? '')),
        kind: i.kind === 'eml' ? 'eml' : 'mbox',
        mailbox: String(i.mailbox ?? '').trim(),
      }));
      if (!items.length || items.some((i) => !i.path || !i.mailbox)) throw new ConfigError('가져올 메일함을 하나 이상 고르고 저장할 이름을 확인하세요.');
      await start('import', config.dataDir, async (current, signal) => {
        const { total, results } = await importAll({
          config,
          items,
          limit,
          signal,
          onProgress: (p) =>
            Object.assign(current, { stage: p.mailbox, copying: p.copying, index: p.index, count: p.count, done: p.done, total: p.total, summary: p.summary }),
        });
        if (total.ok && !total.more) await saveSetup(config.dataDir, { importDone: true });
        return { summary: total, entries: results };
      });
      return { started: true };
    },

    'POST /api/stop': async () => {
      abort?.abort();
      return { stopping: Boolean(job?.running) };
    },

    'GET /api/status': async () => ({ job: job ?? null }),
  };

  async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > 100_000) throw new ConfigError('요청이 너무 큽니다.');
      chunks.push(chunk as Buffer);
    }
    return chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
  }

  const send = (response: ServerResponse, status: number, body: unknown, type = 'application/json') => {
    response.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
    response.end(type === 'application/json' ? JSON.stringify(body) : (body as string));
  };

  const server = createServer(async (request, response) => {
    try {
      // 다른 사이트가 이 PC의 주소를 가로채 부르는 것(DNS rebinding)을 막는다.
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(request.headers.host ?? '')) return send(response, 403, { error: 'forbidden' });
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (request.method === 'GET' && path === '/api/ping') return send(response, 200, { app: APP_ID, root });
      if (request.method === 'GET' && path === '/') {
        const html = await readFile(new URL('./ui.html', import.meta.url), 'utf8');
        return send(response, 200, html.replace('__TOKEN__', token).replace('__ERRORS__', JSON.stringify(ERRORS)).replace('__IMAP_FALLBACK__', IMAP_FALLBACK), 'text/html');
      }
      const route = routes[`${request.method} ${path}`];
      if (!route) return send(response, 404, { error: 'not_found' });
      // 화면에 심은 값이 없으면 거절한다. 다른 웹페이지는 이 값을 읽을 수 없다.
      if (request.headers['x-wmail-token'] !== token) return send(response, 403, { error: 'forbidden' });
      send(response, 200, await route(await readBody(request)));
    } catch (err) {
      if (err instanceof ConfigError) return send(response, 400, { error: 'config', message: err.message });
      send(response, 500, { error: err instanceof ImapError ? err.kind : errorKind(err) });
    }
  });
  return Object.assign(server, {
    stopJob: async () => {
      abort?.abort();
      await jobDone;
    },
  });
}

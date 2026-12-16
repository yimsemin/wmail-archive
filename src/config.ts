import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ImapSettings } from './imap.ts';

export class ConfigError extends Error {}

export interface Config {
  imap: ImapSettings;
  /** 비어 있으면 INBOX와 보낸편지함 */
  mailboxes: string[];
  archiveDir: string;
  /** undefined면 원본을 저장하지 않는다. */
  emlDir: string | undefined;
  dataDir: string;
  maxMessageBytes: number;
  /** 이 날짜보다 앞의 메일은 저장하지 않는다. */
  since?: Date | undefined;
}

type Env = Record<string, string | undefined>;

const LOCAL = /^(127\.0\.0\.1|localhost)$/;

function int(value: string | undefined, fallback: number, name: string): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new ConfigError(`${name}은(는) 1 이상의 정수여야 합니다.`);
  return n;
}

/** 링크(바로 가기 폴더)를 풀어 실제 위치를 구한다. 아직 없는 하위 경로는 그대로 붙인다. */
function realLocation(path: string): string {
  if (existsSync(path)) return realpathSync.native(path);
  const parent = dirname(path);
  return parent === path ? path : join(realLocation(parent), basename(path));
}

export function isInside(child: string, parent: string): boolean {
  const rel = relative(realLocation(parent), realLocation(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** YYYY-MM-DD를 PC 시간대의 그날 0시로 읽는다. */
export function sinceOf(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const date = new Date(`${value}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime())) throw new ConfigError('보관 시작일은 2025-01-01 형식으로 입력하세요.');
  return date;
}

/** 상대 경로는 base(프로젝트 폴더) 기준이다. */
export function readPaths(env: Env, base: string) {
  if (!env['ARCHIVE_DIR']) throw new ConfigError('ARCHIVE_DIR(보관 폴더)을 설정하세요.');
  const archiveDir = resolve(base, env['ARCHIVE_DIR']);
  const dataDir = resolve(base, env['DATA_DIR'] || 'data');
  // 원본 .eml은 켠 경우에만 저장한다.
  const emlDir = env['SAVE_EML'] === 'on' ? resolve(base, env['EML_DIR'] || join(dataDir, 'eml')) : undefined;
  for (const [name, path] of [['DATA_DIR', dataDir], ['EML_DIR', emlDir]] as const) {
    if (path && isInside(path, archiveDir)) throw new ConfigError(`${name}은(는) 보관 폴더(ARCHIVE_DIR) 밖이어야 합니다.`);
  }
  return { archiveDir, emlDir, dataDir };
}

export function readConfig(env: Env, base: string): Config {
  const missing = ['IMAP_HOST', 'IMAP_USER', 'IMAP_PASSWORD'].filter((k) => !env[k]);
  if (missing.length) throw new ConfigError(`설정이 없습니다: ${missing.join(', ')}`);

  const security = env['IMAP_SECURITY'] || 'tls';
  if (!['tls', 'starttls', 'none'].includes(security)) throw new ConfigError('IMAP_SECURITY는 tls 또는 starttls입니다.');
  if (security === 'none' && !LOCAL.test(env['IMAP_HOST']!)) throw new ConfigError('암호화 없는 접속은 localhost에만 허용합니다.');

  return {
    imap: {
      host: env['IMAP_HOST']!,
      port: int(env['IMAP_PORT'], 993, 'IMAP_PORT'),
      security: security as ImapSettings['security'],
      user: env['IMAP_USER']!,
      password: env['IMAP_PASSWORD']!,
    },
    mailboxes: (env['MAILBOXES'] ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    ...readPaths(env, base),
    since: sinceOf(env['KEEP_SINCE']),
    maxMessageBytes: int(env['MAX_MESSAGE_MB'], 100, 'MAX_MESSAGE_MB') * 1024 * 1024,
  };
}

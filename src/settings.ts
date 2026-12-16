/** 화면에서 입력한 설정을 .env에 읽고 쓴다. */
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { ConfigError } from './config.ts';

export const KEYS = [
  'IMAP_HOST',
  'IMAP_PORT',
  'IMAP_SECURITY',
  'IMAP_USER',
  'IMAP_PASSWORD',
  'MAILBOXES',
  'ARCHIVE_DIR',
  'SAVE_EML',
  'EML_DIR',
  'DATA_DIR',
  'MAX_MESSAGE_MB',
  'KEEP_SINCE',
] as const;

export type Settings = Partial<Record<(typeof KEYS)[number], string>>;

export async function readSettings(path: string): Promise<Settings> {
  if (!existsSync(path)) return {};
  return parseEnv(await readFile(path, 'utf8')) as Settings;
}

/** 값에 없는 따옴표로 감싼다. '#'이나 공백이 있는 비밀번호와 경로가 그대로 남는다. */
function quote(value: string): string {
  if (/[\r\n]/.test(value)) throw new ConfigError('설정 값에는 줄바꿈을 쓸 수 없습니다.');
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('`')) return `\`${value}\``;
  if (!value.includes('"') && !value.includes('\\n')) return `"${value}"`;
  throw new ConfigError('따옴표 세 종류(\' " `)를 모두 쓴 값은 저장할 수 없습니다.');
}

export async function writeSettings(path: string, settings: Settings): Promise<void> {
  const lines = KEYS.filter((k) => settings[k]).map((k) => `${k}=${quote(settings[k]!)}`);
  const temp = `${path}.tmp`;
  await writeFile(temp, `# 이 파일에는 메일 비밀번호가 있습니다. 공유하지 마세요.\n${lines.join('\n')}\n`, { mode: 0o600 });
  await rename(temp, path);
}

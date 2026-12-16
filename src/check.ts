/** 화면에 입력한 설정이 뜻대로 읽히는지 저장 전에 항목별로 확인한다. */
import { existsSync, statSync } from 'node:fs';
import { readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { isInside, sinceOf } from './config.ts';
import type { Settings } from './settings.ts';

export interface Check {
  field: keyof Settings;
  level: 'ok' | 'warn' | 'error';
  message: string;
}

const PATH_KEYS = ['ARCHIVE_DIR', 'EML_DIR', 'DATA_DIR'] as const;

/** 탐색기의 "경로로 복사"가 붙이는 따옴표를 뺀다. */
export const unquote = (value: string): string => value.trim().replace(/^"(.*)"$/, '$1').trim();

export function normalize(settings: Settings): Settings {
  const next = { ...settings };
  for (const key of PATH_KEYS) if (next[key]) next[key] = unquote(next[key]);
  return next;
}

/** 그 위치 또는 가장 가까운 상위 폴더에 파일을 만들 수 있는지 본다. */
async function writable(path: string): Promise<boolean> {
  let dir = path;
  while (!existsSync(dir)) {
    if (dirname(dir) === dir) return false;
    dir = dirname(dir);
  }
  const probe = join(dir, `.wmail-check-${process.pid}`);
  try {
    await writeFile(probe, '', { flag: 'wx' });
    await rm(probe);
    return true;
  } catch {
    return false;
  }
}

async function folder(field: (typeof PATH_KEYS)[number], path: string): Promise<Check> {
  const check = (level: Check['level'], message: string): Check => ({ field, level, message: `${message} — ${path}` });
  if (existsSync(path) && !statSync(path).isDirectory()) return check('error', '폴더가 아니라 파일입니다');
  if (!existsSync(parse(path).root)) return check('error', '드라이브를 찾을 수 없습니다');
  if (!(await writable(path))) return check('error', '이 위치에는 파일을 쓸 수 없습니다');
  if (!existsSync(path)) return check('warn', '새로 만드는 폴더입니다');
  if (field !== 'ARCHIVE_DIR') return check('ok', '사용할 수 있습니다');

  const entries = await readdir(path);
  const { bavail, bsize } = await statfs(path);
  const free = `여유 공간 ${((bavail * bsize) / 1024 ** 3).toFixed(0)}GB`;
  if (!entries.length) return check('ok', `빈 폴더입니다. ${free}`);
  if (entries.includes('README.md') && (await readdir(path, { withFileTypes: true })).some((e) => e.isDirectory() && existsSync(join(path, e.name)))) {
    return check('ok', `이미 사용 중인 보관함입니다. ${free}`);
  }
  return check('warn', `다른 파일이 ${entries.length}개 있습니다. ${free}`);
}

async function folders(settings: Settings, root: string): Promise<Check[]> {
  const entered = settings.ARCHIVE_DIR;
  if (!entered) return [{ field: 'ARCHIVE_DIR', level: 'error', message: '보관 폴더를 입력하세요.' }];
  const fullPath = (field: (typeof PATH_KEYS)[number], value: string): Check => ({
    field,
    level: 'error',
    message: `"${value}"은(는) 전체 경로가 아닙니다. 예: D:\\메일보관`,
  });
  const saveEml = settings.SAVE_EML === 'on';
  for (const key of PATH_KEYS) {
    const value = settings[key];
    if (value && !(key === 'EML_DIR' && !saveEml) && !isAbsolute(value)) return [fullPath(key, value)];
  }

  const archive = resolve(entered);
  const data = resolve(root, settings.DATA_DIR || 'data');
  const eml = settings.EML_DIR || join(data, 'eml');
  const result = [await folder('ARCHIVE_DIR', archive)];

  for (const [field, path] of [['EML_DIR', saveEml ? resolve(eml) : undefined], ['DATA_DIR', data]] as const) {
    if (!path) continue;
    if (isInside(path, archive)) result.push({ field, level: 'error', message: `보관 폴더 밖이어야 합니다 — ${path}` });
    else {
      const checked = await folder(field, path);
      // 기본 위치는 처음에 없는 것이 정상이다.
      result.push(!settings[field] && checked.level === 'warn' ? { field, level: 'ok', message: `기본 위치를 씁니다 — ${path}` } : checked);
    }
  }
  if (saveEml && isInside(archive, resolve(eml))) {
    result.push({ field: 'ARCHIVE_DIR', level: 'warn', message: '보관 폴더가 원본 폴더 안에 있습니다. 따로 두기를 권합니다.' });
  }
  return result;
}

function server(settings: Settings): Check[] {
  const result: Check[] = [];
  const add = (field: keyof Settings, level: Check['level'], message: string) => result.push({ field, level, message });
  const host = settings.IMAP_HOST;
  if (host) {
    if (/[\s/@:]/.test(host) || !host.includes('.') && host !== 'localhost') {
      add('IMAP_HOST', 'error', '서버 이름만 입력하세요. 예: imap.example.com (http://, 메일 주소, 포트 제외)');
    }
  }
  const { IMAP_PORT: port, MAX_MESSAGE_MB: max } = settings;
  if (port) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) add('IMAP_PORT', 'error', '1~65535의 숫자를 입력하세요.');
    else if (n !== 993 && n !== 143) add('IMAP_PORT', 'warn', '흔히 쓰는 포트(993, 143)가 아닙니다.');
  }
  const since = settings.KEEP_SINCE;
  if (since) {
    try {
      sinceOf(since);
      add('KEEP_SINCE', 'warn', `${since}보다 앞의 메일은 받지 않습니다.`);
    } catch (err) {
      add('KEEP_SINCE', 'error', (err as Error).message);
    }
  }
  if (max) {
    const n = Number(max);
    if (!Number.isInteger(n) || n < 1) add('MAX_MESSAGE_MB', 'error', '1 이상의 정수를 입력하세요(단위 MB).');
  }
  return result;
}

export async function checkSettings(settings: Settings, root: string): Promise<Check[]> {
  const value = normalize(settings);
  return [...(await folders(value, root)), ...server(value)];
}

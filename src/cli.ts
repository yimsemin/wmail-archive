/** 화면 없이 쓰는 명령줄: `node src/cli.ts status|sync`. 규격은 docs/agent-interface.md. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectStatus, EXIT, runSync, SUPPORTED_SCHEMAS, syncReport } from './agent.ts';

const root = resolve(import.meta.dirname, '..');
const version = (JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string }).version;

const USAGE = `사용법: node src/cli.ts <명령> [옵션]

  status [--json] [--schema N]
                         보관 상태와 사용자가 해야 할 일을 보여 줍니다(메일 서버에 접속하지 않음).
  sync [--full] [--limit N] [--json] [--schema N]
                         새 메일을 수집합니다(--full은 전체 검증). 처음 설정을 마친 뒤에만 실행됩니다.

--schema N: 출력 규격 번호(지금은 1만 지원). 생략하면 가장 새 번호입니다.

종료 코드: 0 성공, 1 수집 실패, 2 설정 오류·잘못된 사용, 3 실행할 수 없는 상태(계정 정보·보관 폴더 없음, 처음 설정 전, 보관 폴더를 찾을 수 없음, 다른 작업 실행 중)`;

const args = process.argv.slice(2);
const [command, ...rest] = args;
const json = rest.includes('--json');
const OPTIONS: Record<string, string[]> = { status: ['--json', '--schema'], sync: ['--json', '--full', '--limit', '--schema'] };
const VALUE_OPTIONS = ['--limit', '--schema'];

function usage(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(EXIT.config);
}

function valueOf(name: string, what: string): number | undefined {
  const at = rest.indexOf(name);
  if (at < 0) return undefined;
  const n = Number(rest[at + 1]);
  if (!Number.isInteger(n) || n < 1) usage(`${name}은 ${what}`);
  return n;
}

const limitOf = () => valueOf('--limit', '1 이상의 정수여야 합니다.');

const known = command ? OPTIONS[command] : undefined;
if (known) {
  const values = new Set(VALUE_OPTIONS.map((name) => rest.indexOf(name) + 1).filter((i) => i > 0));
  const unknown = rest.find((a, i) => (a.startsWith('-') ? !known.includes(a) : !values.has(i)));
  if (unknown) usage(`알 수 없는 옵션이나 인자: ${unknown}`);
  const schema = valueOf('--schema', '규격 번호(정수)여야 합니다.');
  if (schema !== undefined && !SUPPORTED_SCHEMAS.includes(schema)) usage(`지원하지 않는 규격 번호입니다: ${schema} (지원: ${SUPPORTED_SCHEMAS.join(', ')})`);
}

if (command === 'status') {
  const status = await collectStatus(root, version);
  if (json) {
    console.log(JSON.stringify(status));
  } else {
    console.log(`보관 폴더: ${status.archive_dir ?? '(설정 안 됨)'}`);
    console.log(`마지막 성공: ${status.last_success_at ?? '없음'}`);
    for (const item of status.needs_user) console.log(`확인 필요: ${item.message}`);
  }
} else if (command === 'sync') {
  const abort = new AbortController();
  process.on('SIGINT', () => abort.abort());
  const result = await runSync(root, { full: rest.includes('--full'), limit: limitOf(), onProgress: (line) => !json && process.stderr.write(`\r${line}   `) }, undefined, abort.signal);
  if (json) {
    console.log(JSON.stringify(syncReport(result)));
  } else if (result.summary) {
    const s = result.summary;
    console.log(`\n${result.message}: 새로 저장 ${s.collected}통, 이미 있음 ${s.duplicates}통, 실패 ${s.failed}통${s.more ? ' (남은 메일이 있어 다시 실행해야 합니다)' : ''}`);
  } else {
    console.error(`${result.message}`);
  }
  process.exitCode = result.exit;
} else {
  usage(command ? `알 수 없는 명령: ${command}` : '명령을 지정하세요.');
}

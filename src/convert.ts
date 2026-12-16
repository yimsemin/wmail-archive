/** 본문 HTML과 첨부파일을 AI가 읽을 Markdown으로 바꾼다. */
import { Worker } from 'node:worker_threads';
import TurndownService from 'turndown';
import { decodeText, hasUtf16Bom } from './korean.ts';

const MAX_INPUT = 50 * 1024 * 1024;
const MAX_OUTPUT = 400_000;
const TIMEOUT_MS = 90_000;

const DOCUMENTS = new Set(['hwp', 'hwpx', 'hml', 'pdf', 'docx', 'xlsx', 'xls', 'pptx', 'ppt', 'odt']);
const TEXTS = new Set(['txt', 'csv', 'tsv', 'md', 'json', 'xml', 'ics', 'log']);

const IMAGE_NAME = /\.(png|jpe?g|jfif|gif|bmp|webp|tiff?|heic|svg)$/i;

/** 이름이나 MIME 형식과 무관하게 파일 첫머리로 그림을 알아본다. 그림이면 알맞은 확장자를 돌려준다. */
function imageType(content: Uint8Array): string | undefined {
  const head = Buffer.from(content.subarray(0, 12)).toString('latin1');
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (head.startsWith('\xff\xd8\xff')) return 'jpg';
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('BM') && head.slice(6, 10) === '\0\0\0\0') return 'bmp';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (head.startsWith('II*\0') || head.startsWith('MM\0*')) return 'tif';
  return undefined;
}

/** 그림인데 이름이 그림이 아니면 실제 확장자를 붙인다. */
export function withImageExtension(filename: string, content: Uint8Array): string {
  const type = imageType(content);
  return type && !IMAGE_NAME.test(filename) ? `${filename}.${type}` : filename;
}

const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
turndown.remove(['script', 'style', 'head', 'title']);
// 메일의 표는 배치용이 많아 Markdown 표 대신 줄마다 " | "로 잇는다. 값 검색에는 충분하다.
turndown.addRule('cell', {
  filter: ['td', 'th'],
  replacement: (content) => {
    const text = content.replace(/\s*\n\s*/g, ' ').trim();
    return text ? `${text} | ` : '';
  },
});
turndown.addRule('row', {
  filter: 'tr',
  replacement: (content) => {
    const row = content.replace(/\s*\|\s*$/, '').trim();
    return row ? `\n${row}\n` : '';
  },
});
// 추적용 그림과 긴 data URL은 남기지 않는다.
turndown.addRule('image', { filter: 'img', replacement: (_, node) => (node as { getAttribute(n: string): string | null }).getAttribute('alt') ?? '' });

export function htmlToMarkdown(html: string): string {
  return turndown
    .turndown(html)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface Extraction {
  /** 저장할 추출본. 없으면 만들지 않는다. */
  text?: string;
  /** 본문 .md의 첨부 목록에 적는 결과 */
  note: string;
}

type WorkerReply = { ok: true; text: string; imageBased: boolean } | { ok: false; code: string };

function runParser(content: Uint8Array): Promise<WorkerReply> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./extract-worker.ts', import.meta.url), {
      workerData: content,
      resourceLimits: { maxOldGenerationSizeMb: 1024 },
      env: { ...process.env, KORDOC_OFFLINE: '1' },
      stdout: true,
      stderr: true,
    });
    const done = (reply: WorkerReply) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(reply);
    };
    const timer = setTimeout(() => done({ ok: false, code: 'TIMEOUT' }), TIMEOUT_MS);
    worker.once('message', done);
    worker.once('error', () => done({ ok: false, code: 'PARSE_ERROR' }));
    worker.once('exit', () => done({ ok: false, code: 'PARSE_ERROR' }));
  });
}

const FAILURES: Record<string, string> = {
  ENCRYPTED: '암호가 걸려 있음',
  DRM_PROTECTED: '문서 보안(DRM)이 걸려 있음',
  IMAGE_BASED_PDF: '스캔 문서라 글자가 없음',
  TIMEOUT: '시간 초과',
  UNSUPPORTED_FORMAT: '지원하지 않는 형식',
};

function capped(text: string): Extraction {
  if (text.length <= MAX_OUTPUT) return { text, note: '추출함' };
  return { text: `${text.slice(0, MAX_OUTPUT)}\n\n(이하 잘림. 원본 파일을 확인하세요.)\n`, note: '일부만 추출함(길어서 잘림)' };
}

/** NUL 바이트가 있으면 글이 아니다. UTF-16 글은 BOM으로 구분한다. */
const isBinary = (content: Uint8Array) => content.includes(0) && !hasUtf16Bom(content);

export async function extract(filename: string, content: Uint8Array): Promise<Extraction> {
  const extension = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
  const known = DOCUMENTS.has(extension) || TEXTS.has(extension) || extension === 'html' || extension === 'htm';
  if (!known) return { note: '추출 안 함(원본만 저장)' };
  if (content.length > MAX_INPUT) return { note: '추출 안 함(파일이 큼)' };

  const textual = TEXTS.has(extension) || extension === 'html' || extension === 'htm';
  // 이름만 글인 파일(압축 파일 등)을 글로 읽으면 깨진 글자만 남는다.
  if (textual && isBinary(content)) return { note: '추출 안 함(글이 아닌 파일)' };

  if (TEXTS.has(extension)) {
    const { text, utf8 } = decodeText(content);
    // UTF-8 텍스트는 원본 그대로 읽을 수 있다.
    return utf8 ? { note: '원본이 텍스트' } : capped(text);
  }
  if (extension === 'html' || extension === 'htm') return capped(htmlToMarkdown(decodeText(content).text));

  const reply = await runParser(content);
  if (!reply.ok) return { note: `추출 실패(${FAILURES[reply.code] ?? '파일을 해석하지 못함'})` };
  if (!reply.text.trim()) return { note: reply.imageBased ? '추출 실패(스캔 문서라 글자가 없음)' : '추출 실패(글자가 없음)' };
  const result = capped(`${reply.text.trim()}\n`);
  return reply.imageBased ? { ...result, note: '일부만 추출함(스캔 쪽 포함)' } : result;
}

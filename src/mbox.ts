/** Thunderbird 등의 mbox 파일을 메일 하나씩 읽는다. 파일은 읽기만 한다. */
import { createReadStream } from 'node:fs';

export interface MboxMessage {
  /** Thunderbird가 붙인 X-Mozilla-* 줄을 뺀 원문. 크기 상한을 넘으면 없다. */
  raw: Buffer | undefined;
  /** 'From ' 구분 줄의 시각. Date 헤더가 없을 때만 쓴다. */
  received: Date;
  /** 파일에서 지금까지 읽은 바이트 */
  position: number;
}

const SEPARATOR = /^From (- |\S+ +)?(Mon|Tue|Wed|Thu|Fri|Sat|Sun) /;
const MARK = Buffer.from('\nFrom ');
/** Thunderbird에서 지웠지만 압축(compact)하기 전이라 파일에 남은 메일 */
const EXPUNGED = 0x0008;

function clean(raw: Buffer): { raw: Buffer; expunged: boolean } {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  const end = crlf >= 0 && (lf < 0 || crlf < lf) ? crlf + 2 : lf >= 0 ? lf + 1 : raw.length;
  const head = raw.subarray(0, end).toString('latin1');
  const status = parseInt(/^X-Mozilla-Status: *([0-9a-f]+)/im.exec(head)?.[1] ?? '0', 16);
  const stripped = head.replace(/^X-Mozilla-(Status2?|Keys):.*\r?\n/gim, '');
  return { raw: Buffer.concat([Buffer.from(stripped, 'latin1'), raw.subarray(end)]), expunged: (status & EXPUNGED) !== 0 };
}

export async function* readMbox(path: string, maxBytes: number): AsyncGenerator<MboxMessage> {
  let parts: Buffer[] = [];
  let size = 0;
  let oversized = false;
  let received = new Date(0);
  let position = 0;
  // 첫 구분 줄도 같은 방식으로 찾도록 줄바꿈 하나를 앞에 둔다.
  let tail = Buffer.from('\n');

  const add = (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes) {
      oversized = true;
      parts = [];
    } else parts.push(chunk);
  };

  function* finish(): Generator<MboxMessage> {
    const joined = Buffer.concat(parts);
    if (oversized) yield { raw: undefined, received, position };
    else if (joined.toString('latin1', 0, 1000).trim()) {
      const message = clean(joined);
      if (!message.expunged) yield { raw: message.raw, received, position };
    }
    parts = [];
    size = 0;
    oversized = false;
  }

  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    position += (chunk as Buffer).length;
    const buffer = Buffer.concat([tail, chunk as Buffer]);
    let start = 0;
    let from = 0;
    let keep = -1;
    for (let at = buffer.indexOf(MARK, from); at >= 0; at = buffer.indexOf(MARK, from)) {
      const end = buffer.indexOf(0x0a, at + 1);
      if (end < 0) {
        keep = at;
        break;
      }
      const line = buffer.toString('latin1', at + 1, end).trimEnd();
      if (SEPARATOR.test(line)) {
        if (at + 1 > start) add(buffer.subarray(start, at + 1));
        yield* finish();
        const date = new Date(line.replace(SEPARATOR, '$2 '));
        received = Number.isNaN(date.getTime()) ? new Date(0) : date;
        start = end + 1;
        // 구분 줄 바로 뒤의 줄바꿈부터 다시 찾는다.
        from = end;
      } else from = at + 1;
    }
    // 다음 조각과 걸친 구분 줄을 놓치지 않게 끝부분을 넘긴다.
    if (keep < 0) keep = Math.max(start, buffer.length - MARK.length + 1);
    keep = Math.max(keep, start);
    add(buffer.subarray(start, keep));
    tail = Buffer.from(buffer.subarray(keep));
  }
  add(tail);
  yield* finish();
}

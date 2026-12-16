// 첨부파일은 신뢰할 수 없는 입력이라 별도 스레드에서 해석한다. 멈추거나 메모리를 다 써도 수집은 계속된다.
import { parentPort, workerData } from 'node:worker_threads';
import { parse } from 'kordoc';

// kordoc의 진행 안내는 화면에 내지 않는다.
console.log = console.warn = console.info = () => {};

const result = await parse(Buffer.from(workerData as Uint8Array), { ocr: false });
parentPort!.postMessage(
  result.success
    ? { ok: true, text: result.markdown, imageBased: result.isImageBased === true }
    : { ok: false, code: result.code ?? 'PARSE_ERROR' },
);

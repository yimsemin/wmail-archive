// Node의 TextDecoder는 'euc-kr' 계열에서 CP949 확장 글자(똠, 쌰 등)를 깨뜨린다.
// postal-mime이 TextDecoder로 본문을 해석하므로 이 문자셋만 iconv-lite로 바꿔 끼운다.
import iconv from 'iconv-lite';

const KOREAN = new Set(['euc-kr', 'cseuckr', 'csksc56011987', 'iso-ir-149', 'korean', 'ks_c_5601-1987', 'ks_c_5601-1989', 'ksc5601', 'ksc_5601', 'windows-949']);

const Native = globalThis.TextDecoder;

class KoreanAwareDecoder extends Native {
  readonly #korean: boolean;

  constructor(label = 'utf-8', options?: ConstructorParameters<typeof Native>[1]) {
    const korean = KOREAN.has(label.trim().toLowerCase());
    super(korean ? 'utf-8' : label, options);
    this.#korean = korean;
  }

  override get encoding(): string {
    return this.#korean ? 'euc-kr' : super.encoding;
  }

  override decode(...args: Parameters<InstanceType<typeof Native>['decode']>): string {
    const [input, options] = args;
    if (!this.#korean) return super.decode(input, options);
    if (!input) return '';
    const bytes = ArrayBuffer.isView(input) ? Buffer.from(input.buffer, input.byteOffset, input.byteLength) : Buffer.from(input);
    return iconv.decode(bytes, 'cp949');
  }
}

globalThis.TextDecoder = KoreanAwareDecoder;

export const hasUtf16Bom = (b: Uint8Array): boolean => (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff);

/** UTF-16은 BOM으로 알아보고, 그 밖에 UTF-8이 아니면 CP949로 읽는다. 문자셋 정보가 없는 첨부 텍스트에 쓴다. */
export function decodeText(bytes: Uint8Array): { text: string; utf8: boolean } {
  if (hasUtf16Bom(bytes)) return { text: new Native(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(bytes), utf8: false };
  try {
    return { text: new Native('utf-8', { fatal: true }).decode(bytes), utf8: true };
  } catch {
    return { text: iconv.decode(Buffer.from(bytes), 'cp949'), utf8: false };
  }
}

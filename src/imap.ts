import { ImapFlow, type ImapFlowOptions } from 'imapflow';

const FETCH_CHUNK = 1024 * 1024;

export class ImapError extends Error {
  readonly kind: string;
  /** 이 메일 하나의 문제다. 다른 메일은 계속 처리할 수 있다. */
  readonly perMessage: boolean;
  constructor(kind: string, perMessage = false) {
    super(kind);
    this.kind = kind;
    this.perMessage = perMessage;
  }
}

export interface MailboxInfo {
  path: string;
  specialUse?: string | undefined;
}

export interface MessageInfo {
  uid: number;
  size: number;
  internalDate: Date;
  /** 헤더 전체의 원문. 일부 항목만 요청하면 서버에 따라 원문과 달라진다. */
  headers: Uint8Array;
}

/** 동기화가 쓰는 읽기 전용 메일 원본 */
export interface MailSource {
  listMailboxes(): Promise<MailboxInfo[]>;
  /** 읽기 전용(EXAMINE)으로 연다. */
  open(path: string): Promise<{ uidValidity: string }>;
  /** 현재 메일함에서 after보다 큰 UID, 오름차순 */
  uidsAfter(after: number): Promise<number[]>;
  /** 서버가 받은 날짜가 since 이후인 UID, 오름차순 */
  uidsSince(since: Date): Promise<number[]>;
  /** 서버에 없는 UID는 결과에서 빠진다. */
  info(uids: number[]): Promise<MessageInfo[]>;
  read(uid: number): AsyncIterable<Uint8Array>;
  close(): Promise<void>;
}

export interface ImapSettings {
  host: string;
  port: number;
  security: 'tls' | 'starttls' | 'none';
  user: string;
  password: string;
}

function wrap(err: unknown): ImapError {
  if (err instanceof ImapError) return err;
  const e = err as { authenticationFailed?: boolean; code?: string };
  if (e?.authenticationFailed) return new ImapError('imap_auth_failed');
  // 서버 응답 문장에는 메일 내용이 섞일 수 있어 코드만 남긴다.
  return new ImapError(`imap_${String(e?.code ?? 'error').toLowerCase().replace(/[^a-z0-9_]/g, '')}`);
}

export async function connectImap(
  settings: ImapSettings,
  transport?: ImapFlowOptions['transport'],
): Promise<MailSource> {
  const client = new ImapFlow({
    host: settings.host,
    port: settings.port,
    secure: settings.security === 'tls',
    ...(settings.security === 'starttls' && { doSTARTTLS: true }),
    ...(settings.security === 'none' && { doSTARTTLS: false }),
    auth: { user: settings.user, pass: settings.password },
    logger: false,
    disableAutoIdle: true,
    disableCompression: true,
    connectionTimeout: 30_000,
    greetingTimeout: 20_000,
    socketTimeout: 120_000,
    ...(transport && { transport }),
  });
  // 연결 오류는 진행 중인 명령이 실패하면서 전달된다.
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (err) {
    client.close();
    throw wrap(err);
  }

  const run = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throw wrap(err);
    }
  };

  return {
    listMailboxes: () =>
      run(async () =>
        (await client.list())
          .filter((m) => !m.flags.has('\\Noselect'))
          .map((m) => ({ path: m.path, specialUse: m.specialUse })),
      ),

    open: (path) =>
      run(async () => {
        const box = await client.mailboxOpen(path, { readOnly: true });
        return { uidValidity: String(box.uidValidity) };
      }),

    uidsAfter: (after) =>
      run(async () => {
        if (!client.mailbox || client.mailbox.exists === 0) return [];
        // "n:*"는 새 메일이 없어도 마지막 메일을 돌려주므로 다시 거른다.
        const found = await client.search({ uid: `${after + 1}:*` }, { uid: true });
        if (!found) throw new ImapError('imap_search_failed');
        return found.filter((uid) => uid > after).sort((a, b) => a - b);
      }),

    uidsSince: (since) =>
      run(async () => {
        if (!client.mailbox || client.mailbox.exists === 0) return [];
        const found = await client.search({ since }, { uid: true });
        if (!found) throw new ImapError('imap_search_failed');
        return found.sort((a, b) => a - b);
      }),

    info: (uids) =>
      run(async () => {
        if (!uids.length) return [];
        const rows = await client.fetchAll(
          uids.join(','),
          {
            uid: true,
            size: true,
            internalDate: true,
            headers: true,
          },
          { uid: true },
        );
        const complete = rows.filter((r) => r.size !== undefined && r.internalDate !== undefined);
        // 있는 메일의 정보가 빠졌으면 "삭제됨"으로 넘기지 않고 멈춘다.
        const seen = new Set(complete.map((r) => r.uid));
        if (rows.some((r) => uids.includes(r.uid) && !seen.has(r.uid))) throw new ImapError('imap_incomplete_fetch');
        return complete
          .map((r) => ({
            uid: r.uid,
            size: r.size!,
            internalDate: new Date(r.internalDate!),
            headers: r.headers ?? new Uint8Array(),
          }))
          .sort((a, b) => a.uid - b.uid);
      }),

    async *read(uid) {
      let start = 0;
      while (true) {
        // BODY.PEEK[]<start.len>: 읽음 상태를 바꾸지 않고 원문 바이트를 그대로 받는다.
        const msg = await run(() =>
          client.fetchOne(String(uid), { uid: true, source: { start, maxLength: FETCH_CHUNK } }, { uid: true }),
        );
        if (!msg) throw new ImapError('message_gone', true);
        const chunk = msg.source;
        if (!chunk?.length) return;
        yield chunk;
        // 부분 요청을 무시하는 서버는 한 번에 전체를 보낸다.
        if (chunk.length !== FETCH_CHUNK) return;
        start += chunk.length;
      }
    },

    async close() {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
}

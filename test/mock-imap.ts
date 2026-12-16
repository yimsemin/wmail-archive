import { createServer, type Server, type Socket } from 'node:net';

export interface MockMessage {
  uid: number;
  raw: Buffer;
  flags?: string[];
  /** 서버가 받은 날(SEARCH SINCE용). 예: '2026-12-14' */
  received?: string;
}

export interface MockMailbox {
  uidValidity: number;
  messages: MockMessage[];
  specialUse?: string;
}

function header(raw: Buffer, fields: string[]): Buffer {
  const end = raw.indexOf('\r\n\r\n');
  const lines = raw
    .subarray(0, end)
    .toString('latin1')
    .split('\r\n')
    .filter((() => {
      // 접힌 줄은 앞 헤더를 따른다.
      let keep = false;
      return (l: string) => (/^[ \t]/.test(l) ? keep : (keep = fields.some((f) => l.toUpperCase().startsWith(`${f}:`))));
    })());
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
}

interface Node {
  head: string;
  body: string;
  type: string;
  params: Record<string, string>;
  children: Node[];
}

function parse(text: string): Node {
  const end = text.indexOf('\r\n\r\n');
  const head = text.slice(0, end + 4);
  const body = text.slice(end + 4);
  const value = /^Content-Type: *(.*)$/im.exec(head)?.[1] ?? 'text/plain';
  const [type = '', ...rest] = value.split(';').map((s) => s.trim());
  const params = Object.fromEntries(rest.map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1).replace(/^"|"$/g, '')]));
  const boundary = params['boundary'];
  const children = boundary
    ? body.split(`--${boundary}--`)[0]!.split(`--${boundary}\r\n`).slice(1).map((c) => parse(c.replace(/\r\n$/, '')))
    : [];
  return { head, body, type: type.toLowerCase(), params, children };
}

const quoted = (s: string) => `"${s.replace(/["\\]/g, '\\$&')}"`;
const pairs = (o: Record<string, string>) => {
  const list = Object.entries(o).map(([k, v]) => `${quoted(k)} ${quoted(v)}`);
  return list.length ? `(${list.join(' ')})` : 'NIL';
};

function structure(node: Node): string {
  const [major = '', minor = ''] = node.type.split('/');
  if (node.children.length) return `(${node.children.map(structure).join('')} ${quoted(minor)} ${pairs(node.params)} NIL NIL NIL)`;
  const encoding = /^Content-Transfer-Encoding: *(\S+)/im.exec(node.head)?.[1] ?? '7bit';
  const id = /^Content-ID: *(\S+)/im.exec(node.head)?.[1];
  const disposition = /^Content-Disposition: *(\w+)(?:; *filename="([^"]*)")?/im.exec(node.head);
  const dsp = disposition ? `(${quoted(disposition[1]!)} ${pairs(disposition[2] ? { filename: disposition[2] } : {})})` : 'NIL';
  const lines = major === 'text' ? ' 1' : '';
  return `(${quoted(major)} ${quoted(minor)} ${pairs(node.params)} ${id ? quoted(id) : 'NIL'} NIL ${quoted(encoding)} ${node.body.length}${lines} NIL ${dsp} NIL NIL)`;
}

/** BODY[...] 안의 구역 이름에 해당하는 바이트 */
function section(raw: Buffer, name: string): Buffer {
  if (!name) return raw;
  const text = raw.toString('latin1');
  const root = parse(text);
  if (name === 'HEADER') return Buffer.from(root.head, 'latin1');
  if (name === 'TEXT') return Buffer.from(root.body, 'latin1');
  const mime = name.endsWith('.MIME');
  let node = root;
  for (const n of name.replace('.MIME', '').split('.').map(Number)) node = node.children.length ? node.children[n - 1]! : node;
  return Buffer.from(mime ? node.head : node.body, 'latin1');
}

/** 합성 메일만 다루는 시험용 IMAP4rev1 서버. 받은 명령을 commands에 남긴다. */
export class MockImap {
  commands: string[] = [];
  private server?: Server;
  private sockets = new Set<Socket>();
  port = 0;
  mailboxes: Record<string, MockMailbox>;

  constructor(mailboxes: Record<string, MockMailbox>) {
    this.mailboxes = mailboxes;
  }

  async start(): Promise<void> {
    this.server = createServer((socket) => this.serve(socket));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as { port: number }).port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise((resolve) => this.server!.close(resolve));
  }

  private serve(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('error', () => {});
    let buffer = '';
    let selected: MockMailbox | undefined;
    socket.write('* OK [CAPABILITY IMAP4rev1] mock ready\r\n');
    socket.on('data', (data) => {
      buffer += data.toString('latin1');
      let at: number;
      while ((at = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const [tag = '', ...rest] = line.split(' ');
        let command = rest.join(' ');
        const upper = command.toUpperCase();
        this.commands.push(upper.startsWith('LOGIN') ? 'LOGIN' : command);
        const reply = (text = 'OK done') => socket.write(`${tag} ${text}\r\n`);

        if (upper.startsWith('CAPABILITY')) {
          socket.write('* CAPABILITY IMAP4rev1\r\n');
          reply();
        } else if (upper.startsWith('LOGIN')) reply();
        else if (upper.startsWith('LIST')) {
          if (command.endsWith('""')) socket.write('* LIST (\\Noselect) "/" ""\r\n');
          else {
            for (const [name, box] of Object.entries(this.mailboxes)) {
              socket.write(`* LIST (\\HasNoChildren${box.specialUse ? ` ${box.specialUse}` : ''}) "/" "${name}"\r\n`);
            }
          }
          reply();
        } else if (upper.startsWith('LSUB')) reply();
        else if (upper.startsWith('EXAMINE') || upper.startsWith('SELECT')) {
          const name = command.split(' ').slice(1).join(' ').replace(/^"|"$/g, '');
          selected = this.mailboxes[name];
          if (!selected) {
            reply('NO no such mailbox');
            continue;
          }
          const next = Math.max(0, ...selected.messages.map((m) => m.uid)) + 1;
          socket.write(`* ${selected.messages.length} EXISTS\r\n* 0 RECENT\r\n`);
          socket.write(`* OK [UIDVALIDITY ${selected.uidValidity}] ok\r\n* OK [UIDNEXT ${next}] ok\r\n`);
          reply('OK [READ-ONLY] done');
        } else if (upper.startsWith('UID SEARCH SINCE')) {
          const since = Date.parse(`${command.split(' ').at(-1)!.replaceAll('-', ' ')} UTC`);
          const found = selected!.messages.filter((m) => Date.parse(m.received ?? '2026-12-14') >= since).map((m) => m.uid);
          socket.write(`* SEARCH${found.map((u) => ` ${u}`).join('')}\r\n`);
          reply();
        } else if (upper.startsWith('UID SEARCH')) {
          const [, from] = /UID (\d+):\*/.exec(upper)!;
          const uids = selected!.messages.map((m) => m.uid);
          const last = Math.max(...uids);
          const low = Math.min(Number(from), last);
          socket.write(`* SEARCH ${uids.filter((u) => u >= low).join(' ')}\r\n`);
          reply();
        } else if (upper.startsWith('UID FETCH')) {
          const set = rest[2]!.split(',').flatMap((part) => {
            const [a, b] = part.split(':').map(Number);
            return Array.from({ length: (b ?? a!) - a! + 1 }, (_, i) => a! + i);
          });
          selected!.messages.forEach((m, index) => {
            if (!set.includes(m.uid)) return;
            command = rest.slice(3).join(' ').toUpperCase();
            socket.write(`* ${index + 1} FETCH (UID ${m.uid}`);
            const literal = (label: string, value: Buffer) => {
              socket.write(` ${label} {${value.length}}\r\n`);
              socket.write(value);
            };
            if (command.includes('BODYSTRUCTURE')) socket.write(` BODYSTRUCTURE ${structure(parse(m.raw.toString('latin1')))}`);
            if (command.includes('RFC822.SIZE')) socket.write(` RFC822.SIZE ${m.raw.length}`);
            if (command.includes('INTERNALDATE')) socket.write(' INTERNALDATE "14-Dec-2026 09:30:00 +0900"');
            if (command.includes('ENVELOPE')) {
              const subject = /^Subject: (.*)$/m.exec(m.raw.toString('latin1'))?.[1]?.trim() ?? '';
              const address = '((NIL NIL "sender" "example.com"))';
              socket.write(
                ` ENVELOPE ("Mon, 14 Dec 2026 09:30:00 +0900" "${subject}" ${address} ${address} ${address} ${address} NIL NIL NIL "<m${m.uid}@example.com>")`,
              );
            }
            if (command.includes('HEADER.FIELDS')) {
              const fields = /HEADER\.FIELDS \(([^)]*)\)/.exec(command)![1]!.split(' ');
              literal(`BODY[HEADER.FIELDS (${fields.join(' ')})]`, header(m.raw, fields));
            }
            for (const [, name = '', from, length] of command.matchAll(/BODY\.PEEK\[([^\]]*)\](?:<(\d+)\.(\d+)>)?/g)) {
              if (name.startsWith('HEADER.FIELDS')) continue;
              const bytes = section(m.raw, name);
              if (from === undefined) literal(`BODY[${name}]`, bytes);
              else literal(`BODY[${name}]<${from}>`, bytes.subarray(Number(from), Number(from) + Number(length)));
            }
            socket.write(')\r\n');
          });
          reply();
        } else if (upper.startsWith('LOGOUT')) {
          socket.write('* BYE bye\r\n');
          reply();
          socket.end();
        } else reply('BAD unsupported');
      }
    });
  }
}

/** 합성 메일. body는 바이트 그대로 붙인다. */
export function mail(id: number, subject: string, body: Buffer | string, extra = ''): Buffer {
  return Buffer.concat([
    Buffer.from(
      `Message-ID: <m${id}@example.com>\r\nDate: Mon, 14 Dec 2026 09:30:00 +0900\r\nFrom: sender@example.com\r\nTo: me@example.com\r\nSubject: ${subject}\r\n${extra}\r\n`,
      'latin1',
    ),
    typeof body === 'string' ? Buffer.from(body) : body,
  ]);
}

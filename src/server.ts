/** 화면 서버를 이 창에서 실행한다. 창을 닫으면 꺼진다. */
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { APP_ID, createApp } from './app.ts';

const root = resolve(import.meta.dirname, '..');
const FIRST_PORT = 47831;
const PORTS = Array.from({ length: 10 }, (_, i) => FIRST_PORT + i);

function openBrowser(url: string): void {
  if (process.env['WMAIL_NO_BROWSER']) return;
  spawn('cmd', ['/c', 'start', '""', url], { stdio: 'ignore', windowsVerbatimArguments: true }).on('error', () => {});
}

async function running(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(500) });
    const body = (await response.json()) as { app?: string; root?: string };
    return body.app === APP_ID && body.root === root;
  } catch {
    return false;
  }
}

const found = (await Promise.all(PORTS.map(async (port) => ((await running(port)) ? port : undefined)))).find(Boolean);
if (found) {
  console.log(`이미 켜져 있습니다: http://127.0.0.1:${found}`);
  openBrowser(`http://127.0.0.1:${found}`);
} else {
  const server = createApp(root);
  for (const port of PORTS) {
    const listening = await new Promise<boolean>((done) => {
      server.once('error', () => done(false));
      server.listen(port, '127.0.0.1', () => done(true));
    });
    server.removeAllListeners('error');
    server.removeAllListeners('listening');
    if (listening) {
      const url = `http://127.0.0.1:${port}`;
      console.log(`메일 보관 화면: ${url}\n이 창을 닫으면 꺼집니다. 진행 중인 작업은 다음에 이어서 할 수 있습니다.`);
      openBrowser(url);
      break;
    }
  }
  if (!server.listening) {
    console.error('화면을 열 포트를 찾지 못했습니다.');
    process.exitCode = 1;
  }
  process.on('exit', () => console.log('서버를 껐습니다.'));
  // Ctrl+C, 창 닫기, 종료 요청: 실행 중인 작업을 중지시켜 잠금과 진행 기록을 정리한 뒤 끈다(최대 10초).
  let closing = false;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    void Promise.race([server.stopJob(), new Promise((done) => setTimeout(done, 10_000))]).finally(() => {
      server.close();
      server.closeAllConnections();
      process.exit(0);
    });
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(signal, shutdown);
}

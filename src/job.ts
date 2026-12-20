/**
 * 새 메일 수집의 진행 상태(job.json)와 사람이 읽는 텍스트 기록(logs/<연-월>.log).
 * 명령줄과 화면이 같은 파일을 써서, 어느 프로세스에서 상태를 물어도 같은 값이 나온다. 규격은 docs/agent-interface.md.
 * 기록에는 메일함 이름, 수, 오류 종류만 남긴다(제목·주소·본문·인증정보 금지).
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lockHeld } from './lock.ts';
import { failureMessage } from './messages.ts';
import type { Progress, RunSummary } from './sync.ts';
import { localTime, writeAtomic } from './store.ts';

export const JOB_STATES = ['running', 'waiting_user', 'finished', 'failed', 'stopped'] as const;
export type JobState = (typeof JOB_STATES)[number];

export interface JobInfo {
  id: string;
  kind: 'sync';
  state: JobState;
  /** 지금 확인 중인 메일함 이름. 접속 중이거나 끝났으면 빈 문자열 */
  stage: string;
  /** 사용자에게 그대로 보여 줘도 되는 단계 이름 */
  stage_label: string;
  /** 그 메일함에서 확인한 메일 수와 전체 수 */
  done: number;
  total: number;
  unit: 'mail';
  started_at: string;
  updated_at: string;
  message: string;
  /** 이 실행의 텍스트 기록 경로 */
  log_file: string;
}

const WRITE_INTERVAL_MS = 1000;
const jobPath = (dataDir: string) => join(dataDir, 'job.json');

/** 가장 최근 수집의 진행 상태. 없으면 null. 실행 중이라고 적혀 있는데 잠금을 쥔 실행이 없으면 비정상 종료로 본다. */
export async function readJob(dataDir: string): Promise<JobInfo | null> {
  let job: JobInfo;
  try {
    job = JSON.parse(await readFile(jobPath(dataDir), 'utf8')) as JobInfo;
  } catch {
    return null;
  }
  if (job.state === 'running' && !(await lockHeld(dataDir))) {
    return { ...job, state: 'failed', stage_label: '중단됨', message: '프로그램이 비정상으로 종료되어 수집이 끝나지 않았습니다. 다시 실행하면 이어서 받습니다.' };
  }
  return job;
}

export interface JobTracker {
  onProgress: (progress: Progress) => void;
  /** 끝났음을 기록한다. summary가 없으면 수집을 시작하지 못하고 오류로 끝난 것이다. */
  finish: (result: { summary?: RunSummary; error?: string; aborted?: boolean }) => Promise<JobInfo>;
}

/** 잠금을 쥔 채로 호출한다. 시작 시점을 job.json에 남기고, 진행·끝을 이어서 기록한다. */
export async function startJob(dataDir: string, now: () => Date = () => new Date()): Promise<JobTracker> {
  const started = now();
  const logFile = join(dataDir, 'logs', `${localTime(started).day.slice(0, 7)}.log`);
  const job: JobInfo = {
    id: `sync-${started.getTime()}`,
    kind: 'sync',
    state: 'running',
    stage: '',
    stage_label: '메일 서버에 접속하는 중',
    done: 0,
    total: 0,
    unit: 'mail',
    started_at: started.toISOString(),
    updated_at: started.toISOString(),
    message: '메일 서버에서 새 메일을 확인하고 있습니다.',
    log_file: logFile,
  };
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (task: () => Promise<unknown>) => (queue = queue.then(task, task).catch(() => undefined));
  const save = () => writeAtomic(jobPath(dataDir), JSON.stringify(job));
  const line = async (text: string) => {
    await mkdir(join(dataDir, 'logs'), { recursive: true });
    await appendFile(logFile, `${now().toISOString()} ${text}\n`);
  };
  const mailboxLine = (name: string, r: RunSummary['mailboxes'][string]) =>
    `${name} 끝: 확인 ${r.checked}통, 새로 저장 ${r.collected}통, 이미 있음 ${r.duplicates}통, 실패 ${r.failed}통`;

  await mkdir(dataDir, { recursive: true });
  await save();
  await line(`시작 ${job.id}`);

  let current = '';
  const ended = new Set<string>();
  let lastWrite = 0;
  return {
    onProgress(p) {
      const changed = p.mailbox !== current;
      if (changed) {
        const previous = current;
        current = p.mailbox;
        const result = previous ? p.summary.mailboxes[previous] : undefined;
        if (result) ended.add(previous);
        void enqueue(async () => {
          if (result) await line(mailboxLine(previous, result));
          await line(`${p.mailbox} 시작: ${p.total}통`);
        });
      }
      const at = now();
      if (!changed && at.getTime() - lastWrite < WRITE_INTERVAL_MS) return;
      lastWrite = at.getTime();
      Object.assign(job, { stage: p.mailbox, stage_label: `${p.mailbox} 메일함 확인 중`, done: p.done, total: p.total, updated_at: at.toISOString() });
      void enqueue(save);
    },

    async finish({ summary, error, aborted }) {
      const failed = Boolean(error) || summary?.ok === false;
      const state: JobState = failed ? 'failed' : aborted || summary?.more ? 'stopped' : 'finished';
      const kind = error ?? summary?.error ?? 'unknown';
      const text = {
        finished: [`완료`, `새 메일 ${summary?.collected ?? 0}통을 저장했습니다.`],
        stopped: [`중지`, aborted ? '중지했습니다. 다시 실행하면 이어서 받습니다.' : `새 메일 ${summary?.collected ?? 0}통을 저장했습니다. 남은 메일이 있어 다시 실행해야 합니다.`],
        failed: [`실패`, failureMessage(kind)],
      }[state as 'finished' | 'stopped' | 'failed'];
      Object.assign(job, { state, stage: '', stage_label: text[0], message: text[1], updated_at: now().toISOString() });
      void enqueue(async () => {
        for (const [name, result] of Object.entries(summary?.mailboxes ?? {})) if (!ended.has(name)) await line(mailboxLine(name, result));
        for (const event of summary?.events ?? []) await line(`알림 ${event}`);
        await line(failed ? `실패 ${kind}` : `${state === 'stopped' ? '중지' : '완료'}: 새로 저장 ${summary?.collected ?? 0}통, 이미 있음 ${summary?.duplicates ?? 0}통, 실패 ${summary?.failed ?? 0}통${summary?.more ? ', 남은 메일 있음' : ''}`);
        await save();
      });
      await queue;
      return { ...job };
    },
  };
}

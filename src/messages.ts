/** 사용자에게 보여 주는 오류·안내 문구. 화면(ui.html)과 명령줄 출력(status·sync)이 같은 문구를 쓴다. */

export const OPEN_SCREEN = '화면을 열어(메일보관.cmd 또는 npm start)';

/** 오류 종류별 한 문장. 화면이 그대로 쓴다. */
export const ERRORS: Record<string, string> = {
  imap_auth_failed: '로그인하지 못했습니다. 계정과 비밀번호, IMAP 사용 허용을 확인하세요.',
  file_enoent: '파일이나 폴더를 찾지 못했습니다. 경로를 확인하세요.',
  file_enospc: '디스크 공간이 모자랍니다.',
  file_eacces: '파일이나 폴더에 접근할 수 없습니다.',
  file_eperm: '파일이나 폴더에 접근할 수 없습니다.',
  file_ebusy: '다른 프로그램이 파일을 쓰고 있습니다. 그 메일 프로그램을 닫고 다시 해 보세요.',
  state_unreadable: '수집 상태 파일(state.json)이 손상되었습니다.',
};

export const IMAP_FALLBACK = '메일 서버에 연결하지 못했습니다. 서버 주소와 네트워크를 확인하세요.';

export const ARCHIVE_MISSING = '보관 폴더를 찾을 수 없습니다. 드라이브 연결이 되어 있는지, 설정의 보관 폴더가 맞는지 확인하세요.';
export const FIRST_SYNC_INCOMPLETE = `처음 수집이 끝나지 않았습니다. ${OPEN_SCREEN} 시작하기 탭의 안내를 끝까지 마치세요.`;

/** 설정이 비어 있을 때 사용자가 할 일. 비어 있지 않으면 null. */
export function missingSetupMessage(missing: { folder: boolean; account: boolean }): string | null {
  const what = missing.folder && missing.account ? '메일 계정 정보와 보관 폴더가 정해지지 않았습니다.' : missing.account ? '메일 계정 정보가 없어 메일을 받을 수 없습니다.' : missing.folder ? '메일을 보관할 폴더가 정해지지 않았습니다.' : null;
  if (!what) return null;
  const input = missing.folder && missing.account ? '메일 서버·계정·비밀번호와 보관 폴더를' : missing.account ? '메일 서버·계정·비밀번호를' : '보관 폴더를';
  return `${what} ${OPEN_SCREEN} 설정 탭에 ${input} 입력하세요.`;
}

/** 수집이 실패했을 때 사용자에게 보여 줄 두 문장(무엇이 문제인지, 무엇을 할지). */
export function failureMessage(kind: string | null | undefined): string {
  if (kind === 'imap_auth_failed') return `메일 서버에 로그인하지 못했습니다. ${OPEN_SCREEN} 설정 탭에서 계정과 비밀번호를 다시 입력하고, 메일 서비스에서 IMAP 사용을 허용했는지 확인하세요.`;
  const known = kind ? (ERRORS[kind] ?? (kind.startsWith('imap_') ? IMAP_FALLBACK : undefined)) : undefined;
  return known ? `수집하지 못했습니다. ${known} 해결한 뒤 다시 실행하세요.` : `수집하지 못했습니다. ${OPEN_SCREEN} 실행 기록을 확인한 뒤 다시 실행하세요.`;
}

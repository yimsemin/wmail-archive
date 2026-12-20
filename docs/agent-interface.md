# 명령줄과 기계가 읽는 출력 (`status --json`, `sync --json`)

화면 없이 상태를 읽고 새 메일을 받는 명령과, 그 출력(JSON)·종료 코드의 약속입니다. AI 에이전트나 스크립트가 이 프로그램을 실행할 때 이 문서만 보면 됩니다. 프로젝트 폴더에서 실행합니다.

```powershell
node src/cli.ts status --json
node src/cli.ts sync --json
```

`npm run cli -- status --json`도 같습니다. 이 명령은 사용자가 요청할 때 한 번 실행합니다. 예약 실행은 하지 않습니다([사용 흐름](workflow.md)).

## 명령

| 명령 | 하는 일 | 메일 서버 접속 |
| --- | --- | --- |
| `status [--json] [--schema N]` | 보관 폴더, 마지막 성공 시각, 사용자가 해야 할 일을 보여 줍니다 | 안 함 |
| `sync [--full] [--limit N] [--json]` | 새 메일을 수집합니다. `--full`은 전체 검증입니다 | 읽기 전용 |

`sync`는 화면의 **새 메일 가져오기**와 같은 코드·잠금·실행 기록을 씁니다. 처음 설정(시작 방식 선택과 첫 수집)을 마치기 전에는 실행하지 않습니다. 처음 설정은 화면에서 합니다.

## 서버를 띄우는 명령

`status`와 `sync`는 화면 서버를 띄우지 않고, 서버가 떠 있어도 필요하지 않습니다. 명령이 끝나면 프로세스도 끝납니다. 서버를 띄우는 명령은 사용자의 화면용입니다.

```powershell
npm start
```

- 화면 서버는 `127.0.0.1`의 `47831`부터 최대 10개 포트 중 비어 있는 곳에서 켜지고, 이 프로젝트의 서버가 이미 있으면 새로 띄우지 않고 그 주소를 알려 줍니다. 찾는 방법은 `GET /api/ping`이 `{"app":"wmail-archive","root":"<프로젝트 폴더>"}`를 돌려주는지 보는 것입니다.
- 서버는 띄운 창(프로세스)이 있는 동안만 켜져 있습니다. 브라우저 탭을 닫거나 작업이 끝나도 꺼지지 않고, 창을 닫아야 꺼집니다.
- Ctrl+C·창 닫기·종료 요청을 받으면 실행 중인 작업을 중지시키고 잠금과 진행 상태(`job.json`)를 정리한 뒤 끕니다(최대 10초). 억지로 끝내면 잠금과 `running` 상태가 남지만, 다음 `status`는 이를 `failed`로 돌려주고 다음 실행이 잠금을 치웁니다.
- 에이전트는 서버를 띄울 필요가 없습니다. 상태와 수집은 `status`·`sync`로 하고, 서버를 띄웠다면 끝난 뒤 그 프로세스를 직접 끝내세요.

## 종료 코드

| 코드 | 뜻 |
| --- | --- |
| 0 | 성공 |
| 1 | 수집 실패(접속·디스크 오류 등). `error`에 종류 코드가 있습니다 |
| 2 | 설정 값 오류(형식이 틀린 값 등) 또는 잘못된 사용 |
| 3 | 지금은 실행할 수 없음: 계정 정보나 보관 폴더가 아직 없음, 처음 설정 전, 보관 폴더를 찾을 수 없음, 다른 작업 실행 중. 서버에 접속하기 전에 멈춥니다 |

## `status --json`

한 줄 JSON을 표준 출력으로 냅니다. 비밀번호·메일 본문·주소는 담지 않습니다.

| 항목 | 뜻 |
| --- | --- |
| `schema` | 규격 번호(지금 1). 기존 항목을 빼거나 뜻을 바꾸면 올립니다. 항목 추가는 올리지 않습니다 |
| `tool`, `version` | 프로그램 이름과 버전 |
| `capabilities` | 이 버전이 지원하는 명령·기능 이름의 목록. 이 출력을 읽는 쪽은 항목 유무로 추측하지 않고 이 목록으로 판단합니다([아래](#capabilities)) |
| `configured` | 계정과 보관 폴더가 모두 설정됨 |
| `entry` | 에이전트가 먼저 읽을 파일(보관 폴더의 `README.md`). 폴더가 없으면 `null` |
| `archive_dir`, `archive_exists` | 보관 폴더 경로와 존재 여부 |
| `last_success_at` | 마지막으로 수집에 성공한 시각(ISO 8601, UTC). 없으면 `null` |
| `last_run` | 마지막 수집의 `at`, `ok`, `error`, `collected`, `more`. 없으면 `null` |
| `job` | 가장 최근 수집의 진행 상태. 수집한 적이 없으면 `null`([아래](#job)) |
| `log_file` | 그 수집의 텍스트 기록 경로. 없으면 `null` |
| `precautions` | 수집 전에 사용자에게 알려 둘 점의 목록. 각 항목은 `step`, `message`, `consent`(`true`면 시작 전에 동의가 필요. 지금은 없음) |
| `needs_user` | 사용자가 해야 할 일의 목록([아래](#needs_user)) |

### `capabilities`

| 이름 | 뜻 |
| --- | --- |
| `status`, `sync` | 같은 이름의 명령 |
| `sync_full`, `sync_limit` | `sync`의 `--full`, `--limit` |
| `job`, `log_file` | `status`의 진행 상태와 텍스트 기록 경로 |
| `precautions` | `status`의 주의 사항 |
| `needs_user_kind` | `needs_user` 항목의 `kind`, `since` |

같은 규격 번호 안에서는 이름을 더할 수만 있습니다.

### `job`

수집이 시작될 때부터 `job.json`(데이터 폴더)에 적고 1초 안팎으로 갱신합니다. 명령줄과 화면의 수집이 같은 파일을 쓰므로 어느 프로세스에서 `status`를 불러도 같은 값이 나옵니다. 끝난 뒤에도 다음 수집이 시작될 때까지 마지막 상태가 남습니다.

```json
{"id":"sync-1766220000000","kind":"sync","state":"running","stage":"INBOX","stage_label":"INBOX 메일함 확인 중","done":120,"total":480,"unit":"mail","started_at":"2026-12-20T08:00:00.000Z","updated_at":"2026-12-20T08:00:05.000Z","message":"메일 서버에서 새 메일을 확인하고 있습니다.","log_file":"C:\\archive-data\\logs\\2026-12.log"}
```

| 항목 | 뜻 |
| --- | --- |
| `kind` | `sync` |
| `state` | `running`, `finished`, `failed`, `stopped`(중지했거나 통수 제한으로 남은 메일이 있음). `waiting_user`는 쓰지 않습니다 |
| `stage`, `stage_label` | 확인 중인 메일함 이름과 사용자에게 보여 줄 단계 이름. 접속 중이거나 끝났으면 `stage`는 빈 문자열 |
| `done`, `total`, `unit` | 그 메일함에서 확인한 메일 수와 전체 수. `unit`은 `mail` |
| `started_at`, `updated_at` | ISO 8601, UTC |
| `message` | 사용자에게 그대로 보여 줘도 되는 한 줄 |
| `log_file` | 이 수집의 텍스트 기록 경로(최상위 `log_file`과 같음) |

`running`이라고 적혀 있는데 잠금을 쥔 실행이 없으면(비정상 종료) `failed`로 돌려줍니다.

### `needs_user`

각 항목은 `code`, `kind`, `message`, `since`입니다. `message`는 사용자에게 그대로 보여 줘도 되는 한국어로, 무엇이 문제인지 한 문장과 해야 할 일 한 문장으로 되어 있습니다. 같은 문구를 `sync`의 `message`(종료 코드 3)와 화면이 씁니다.

| 상황 | `code` | `kind` | `message` |
| --- | --- | --- | --- |
| 계정 정보가 없음 | `not_configured` | `enter` | 메일 계정 정보가 없어 메일을 받을 수 없습니다. 화면을 열어(메일보관.cmd 또는 npm start) 설정 탭에 메일 서버·계정·비밀번호를 입력하세요. |
| 보관 폴더가 정해지지 않음 | `not_configured` | `enter` | 메일을 보관할 폴더가 정해지지 않았습니다. 화면을 열어(메일보관.cmd 또는 npm start) 설정 탭에 보관 폴더를 입력하세요. |
| 둘 다 없음 | `not_configured` | `enter` | 메일 계정 정보와 보관 폴더가 정해지지 않았습니다. 화면을 열어(메일보관.cmd 또는 npm start) 설정 탭에 메일 서버·계정·비밀번호와 보관 폴더를 입력하세요. |
| 로그인 실패 | `last_run_failed` | `password` | 메일 서버에 로그인하지 못했습니다. 화면을 열어(메일보관.cmd 또는 npm start) 설정 탭에서 계정과 비밀번호를 다시 입력하고, 메일 서비스에서 IMAP 사용을 허용했는지 확인하세요. |
| 보관 폴더를 찾을 수 없음 | `archive_missing` | `other` | 보관 폴더를 찾을 수 없습니다. 드라이브 연결이 되어 있는지, 설정의 보관 폴더가 맞는지 확인하세요. |
| 처음 수집을 마치지 않음 | `first_sync_incomplete` | `other` | 처음 수집이 끝나지 않았습니다. 화면을 열어(메일보관.cmd 또는 npm start) 시작하기 탭의 안내를 끝까지 마치세요. |
| 그 밖의 수집 실패 | `last_run_failed` | `other` | 수집하지 못했습니다. (원인 한 문장) 해결한 뒤 다시 실행하세요. |

항목의 `code`와 `kind` 값은 규격 번호가 같으면 바뀌지 않습니다. `message`의 문구는 다듬을 수 있으니 판단에는 `code`와 `kind`를 쓰세요.



| 항목 | 뜻 |
| --- | --- |
| `code` | `not_configured`, `archive_missing`, `last_run_failed`, `first_sync_incomplete` |
| `kind` | 사용자가 할 행동의 종류: `login`, `enter`(설정 입력), `password`, `approve`, `other`. 지금은 `enter`, `password`(계정 인증 실패), `other`만 씁니다 |
| `since` | 그 상태가 시작된 시각(ISO 8601, UTC). 모르면 `null` |

## `sync --json`

`{"schema":1,"ok":…,"error":…,"message":…,"summary":…,"job":…}`를 냅니다. `summary`는 [운영](operations.md#실행-기록)의 실행 기록 한 줄과 같은 항목이고, `job`은 이 실행의 최종 진행 상태(`finished`, `failed`, `stopped`)입니다. 실행하지 못했으면 `summary`와 `job`이 `null`입니다. `more`가 `true`면 남은 메일이 있어 다시 실행해야 합니다. 진행 표시는 표준 오류로 나가며 `--json`에서는 끕니다.

## 호환 정책

- 같은 규격 번호(`schema`) 안에서는 **항목 추가만** 합니다. 기존 항목의 이름 변경·삭제·뜻 변경·형식 변경은 규격 번호를 올립니다. 출력을 읽는 쪽은 모르는 항목을 무시해야 합니다.
- 규격 번호를 올리면 이전 번호의 출력을 `--schema <이전 번호>`로 계속 낼 수 있게 합니다. 유지 기간은 새 번호를 낸 릴리스로부터 **6개월과 두 릴리스 중 더 긴 쪽**이며, 끝내기 전에 `CHANGELOG.md`에 알립니다. `--schema`를 생략하면 가장 새 번호입니다. 출력을 읽는 쪽은 `--schema`로 번호를 고정하는 것을 권합니다. 지원하지 않는 번호는 종료 코드 2입니다. 지금은 1만 있습니다.
- 기능의 유무는 `capabilities`로 알립니다. 이름은 더할 수만 있고, 빼거나 뜻을 바꾸면 규격 번호를 올립니다.
- 이 저장소의 시험(`test/agent-contract.test.ts`)이 `status --json`과 `sync --json`의 필수 항목과 형식을 고정합니다. 이 시험을 고쳐야 하는 변경은 규격 변경이므로 위 정책을 따릅니다.

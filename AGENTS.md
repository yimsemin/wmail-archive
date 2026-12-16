# AGENTS.md

## 프로젝트

- **의도**: IMAP 메일을 PC의 지정 폴더에 본문 `.md`와 첨부파일로 보관해 AI 에이전트가 업무 맥락을 참고하게 한다. Drive 동기화는 Google Drive 데스크톱 앱이 맡는다.
- **사용자**: 본인 한 명. 특정 메일 서비스 전용이 아니다.
- **성공 기준**: AI가 읽고 검색하기 쉬운 저장, 누락·중복 없는 증분 수집, 받아 둔 메일의 재사용, 사용자가 화면에서 직접 실행, 적은 유지보수. 검증된 라이브러리를 활용한다.
- **하지 않을 것**: 메일 발송·관리, 메일 열람 화면, 자동 실행, MCP 서버, AI 모델 연동, 자체 검색, 본문 요약, Drive API·클라우드 배포, 다중 사용자, 별도 DB.
- **지킬 것**: 원본 메일을 바꾸지 않는다(`EXAMINE`, `BODY.PEEK`). 로그·상태에 본문·인증정보를 남기지 않는다. 원본 `.eml`과 상태 파일은 보관 폴더 밖에 둔다. 시험에는 합성 메일만 쓴다. 실제 업무 메일의 대량 수집, 유료 서비스 도입은 승인을 받는다. Thunderbird의 파일은 읽기만 하고 복제본으로 작업한다.

화면 흐름, 수집·보관 정책, 문구를 바꾸기 전에 [docs/workflow.md](docs/workflow.md)를 읽는다. 사용자와 확정한 방향이므로, 어긋나는 변경이 필요하면 구현하기 전에 사용자에게 확인하고, 확정되면 그 문서를 같은 변경에서 고친다.

## 실행과 검증

`npm ci` 뒤 `npm run check`(타입 검사, 모형 IMAP 서버 시험). 평소에는 로컬에서 검증하고, 의존성·런타임을 바꾼 뒤에는 `gh workflow run check.yml`(Windows, Node 24)로 확인한다. 실행은 `메일보관.cmd` 또는 `npm start`. 코드는 `src/`: `server`·`app`(로컬 화면, `ui.html`), `sync`(수집 규칙), `setup`(시작 단계), `imap`, `sources`·`import`·`mbox`(받아 둔 메일), `check`(설정 확인), `store`(식별·폴더·`.md` 쓰기), `convert`·`extract-worker`(변환과 첨부 추출), `korean`(문자셋), `config`·`settings`, `ledger`(저장 기록), `lock`. 계획은 [docs/roadmap.md](docs/roadmap.md), 판단 근거와 미확인 항목은 [docs/decisions.md](docs/decisions.md), 운영은 [docs/operations.md](docs/operations.md)에 있다.

로컬 서버는 그 창에서만 돌고 `127.0.0.1`만 받는다. 포트는 47831부터, 같은 프로젝트의 서버는 하나만 켠다. 화면 확인에는 합성 메일과 별도 설정 파일을 쓴다.

## 작업 방식

- 동작을 바꾸면 `docs/`의 해당 문서와 `CHANGELOG.md`를 함께 고친다. 상태 파일 형식을 바꾸면 `schemaVersion`과 이관 방법을 정한다.

<!-- ysm-baseline:start rev=3062316474 -->
## 공통 작업 규칙

이 구역은 [`ysm-skills` 프로젝트 적용 표준](https://github.com/yimsemin/ysm-skills/blob/main/baseline/project-standard.md)에 따라 갱신한다. 프로젝트 고유 규칙과 채택한 [조건부 기준](https://github.com/yimsemin/ysm-skills/blob/main/baseline/conditional-rules.md)은 관리 구역 밖에 둔다.

- Git 훅은 `core.hooksPath=.githooks`로 활성화한다. 커밋 메시지와 PR 제목·본문에는 기여자와 봇 모두 AI 표식·트레일러를 넣지 않는다.
- 저장소 내부 작업 브랜치는 `feat/`, `fix/`, `docs/`, `chore/`, `ci/` 뒤에 kebab-case를 권장한다. 커밋·PR 제목은 `<type>(<선택 scope>): <요약>` 형식을 따른다.
- `main`과 `develop`은 PR로 갱신한다. `main`의 첫 커밋과 쓰기 권한자가 한 명인 저장소의 직행 선언은 예외다. 보호 브랜치와 태그의 강제 변경은 팀의 승인과 [표준에 명시된 보호 절차](https://github.com/yimsemin/ysm-skills/blob/main/baseline/project-standard.md#git-예외와-프로젝트별-설정)를 따른다.
- Dependabot이 지원하는 의존성 또는 외부 GitHub Actions를 실제로 사용하는 활성 저장소에는 Dependabot을 설정한다. Dependabot PR은 유지관리자가 검토 후 승인해 병합하고 작업 브랜치를 정리한다. 자동 병합은 금지한다.
- 프로젝트 전용 의존성, 가상환경, 캐시와 생성물을 프로젝트 폴더에 둔다. 폴더를 삭제하면 프로젝트 전용 설치물과 파일도 함께 삭제되는 구성을 유지한다.
- 비밀값과 개인·운영 데이터는 Git에 넣지 않는다. GitHub Actions는 기본 읽기 권한을 쓰고 필요한 작업에만 쓰기 권한을 준다. 포크 PR에 시크릿을 노출하지 않는다.
<!-- ysm-baseline:end -->

# wmail-archive

IMAP 메일을 PC의 폴더에 `.md`와 첨부파일로 보관해 AI 에이전트가 업무 맥락을 참고할 수 있게 합니다. 본인 메일함을 보관하는 1인용입니다.

- 메일 1통이 폴더 하나입니다. 본문, 첨부 원본, HWP·PDF·Office 첨부에서 뽑은 글을 담습니다.
- Thunderbird·mbox·`.eml`로 받아 둔 메일을 가져오면 서버에서 다시 내려받지 않습니다.
- 메일 서버는 읽기만 하며, 직접 실행할 때만 가져옵니다.
- 보관 폴더를 Google Drive 데스크톱 앱으로 동기화해 쓸 수 있습니다.
- 화면 없이 명령줄로 상태를 보고 새 메일을 받을 수 있습니다([명령줄 규격](docs/agent-interface.md)).

## 시작하기

필요한 것: Windows, Node.js 24 이상, IMAP 서버 주소·계정·비밀번호. 업무 메일이면 PC와 Drive 보관이 회사 정책에 맞는지 먼저 확인하세요.

`메일보관.cmd`를 더블클릭하면 구성 요소를 설치하고 브라우저에 화면이 열립니다. 첫 화면의 안내를 따라 보관 폴더와 계정을 입력합니다. 검은 창을 닫으면 꺼집니다.

### 터미널에서 설치·실행

```powershell
npm ci
```

```powershell
npm start
```

- 화면 주소는 `http://127.0.0.1:47831`이며, 사용 중이면 다음 번호를 씁니다. `npm start`는 종료할 때까지 실행됩니다.
- `onnxruntime-node` 설치 스크립트를 허용하라는 안내는 무시합니다.
- 비밀번호는 사용자가 화면에서 입력합니다. 프로젝트의 `.env`에 평문으로 저장되므로 읽거나 공유하지 않습니다.

## 문서

- [설치와 설정](docs/setup.md)
- [저장 구조와 오류 복구](docs/operations.md)
- [사용 흐름과 방향](docs/workflow.md)
- [명령줄 규격](docs/agent-interface.md)
- [로드맵](docs/roadmap.md)

## 개발

`npm ci` 뒤 `npm run check`로 검사합니다. 시험에는 합성 메일만 씁니다.

## 라이선스

[MIT](LICENSE)

외부 라이브러리는 저장소에 포함하지 않고 `npm ci`로 설치하며 각자의 라이선스를 따릅니다. 간접 의존성에는 LGPL-3.0(libvips)이 있습니다.

| 라이브러리 | 용도 | 라이선스 |
| --- | --- | --- |
| [imapflow](https://github.com/postalsys/imapflow) | IMAP 수집 | MIT |
| [postal-mime](https://github.com/postalsys/postal-mime) | 메일 해석 | MIT-0 |
| [turndown](https://github.com/mixmark-io/turndown) | HTML 본문 변환 | MIT |
| [kordoc](https://github.com/chrisryugj/kordoc) | 첨부 글 추출 | MIT |
| [iconv-lite](https://github.com/pillarjs/iconv-lite) | 한글 문자셋 | MIT |

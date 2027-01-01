# Folio (foliowiki)

[English](README.md) · [Українська](README.uk.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

**사람과 AI 에이전트를 위한 AI 위키이자 공유 세컨드 브레인입니다. Notion과 Confluence를 대체하는 오픈소스입니다.**
팀의 위키는 Git에 있습니다. 사람은 브라우저에서 함께 실시간으로 작성하고, AI 에이전트는 MCP로 같은 페이지를 읽고 씁니다. 셀프 호스팅은 명령어 하나로 시작할 수 있습니다.

웹사이트: <https://foliowiki.online>

### 👉 [라이브 데모 체험하기](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-ko)

설치도 가입도 필요 없습니다. 로그인 화면에서 Sam을 선택하세요. 공용 로그인이며 데이터는 24시간마다 초기화됩니다. 개인정보나 API 키는 입력하지 마세요.

![Folio: Folio AI가 작업 중인 페이지, 화이트보드, 데이터 표](docs/images/overview.png)

## 빠른 시작

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

<http://localhost:4870>을 열고 첫 계정을 만든 뒤 작성을 시작하세요. 첫 계정이 관리자가 됩니다. 처음 실행할 때는 애플리케이션을 빌드하므로 몇 분이 걸립니다.

설치하기 전에 [라이브 데모](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-ko)를 먼저 써 볼 수도 있습니다.

---

## 왜 Folio인가

- **콘텐츠는 여러분의 것입니다.** 모든 페이지는 직접 관리하는 Git 저장소 안의 일반 파일입니다. 내보내기 절차도 종속도 없습니다. 내일 Folio 사용을 멈춰도 파일은 그대로 남아 있고, 어떤 편집기로든 열 수 있습니다.
- **위키가 갖춰야 할 방식대로 동작합니다.** 실시간 공동 편집, 페이지 트리, 검색, 접근 권한, 변경 이력, 공유를 지원하며 오프라인에서도 계속 쓸 수 있습니다.
- **에이전트도 일급 사용자입니다.** 겉에 붙인 챗봇이 아니라 내장 도우미, 스페이스마다 둘 수 있는 전용 에이전트, 완전한 MCP 서버, 에이전트를 위한 Markdown 링크를 제공합니다.
- **문서, 표, 화이트보드, 다이어그램, 파일이 하나의 트리에 있습니다.** 로드맵 표가 명세서 옆에, 그 옆에 아키텍처 보드와 서명된 PDF가 놓입니다. Obsidian 캔버스와 베이스도 페이지로 열리고, 에이전트가 만드는 인터랙티브 아티팩트도 마찬가지입니다.
- **페이지가 어떻게 연결되는지 볼 수 있습니다.** 스페이스 전체 그래프와 각 페이지 옆의 로컬 그래프는 팀이 이미 쓰는 링크로 만들어지며, 읽는 사람이 열 수 있는 페이지만 보여 줍니다.
- **팀을 위해 만들었습니다.** 그룹, OpenID Connect와 SAML 2.0 통합 로그인(SSO), SCIM 프로비저닝, 감사 로그, 하위 페이지로 상속되는 페이지 제한을 제공합니다.
- **공개할 것만 공개합니다.** 스페이스를 읽기 전용 웹사이트로 게시하고 검색과 방문자용 선택 기능인 "Ask AI"를 붙일 수 있습니다. 인스턴스의 경로, 서브도메인, 자체 도메인 중에서 고를 수 있습니다.
- **실행은 명령어 하나입니다.** 필요한 것은 Docker뿐이며 첫 실행에 별도 설정이 필요 없습니다.

---

## 주요 기능

자세한 내용은 [docs/FEATURES.md](docs/FEATURES.md)를 참고하세요.

- **Git 우선.** Git 저장소가 곧 위키입니다. 데이터베이스에는 색인, 접근 권한, 실시간 편집 상태만 있으며 여러분의 글이 데이터베이스에만 존재하는 일은 없습니다. 브라우저에서 페이지를 편집하고 Sync를 누르면 실제 Git 커밋이 되고, 터미널에서 바꾼 내용도 페이지에 나타납니다.
- **함께 작성.** 문서, 데이터 표, 화이트보드를 여러 명이 동시에 편집합니다. 누가 어디에 커서를 두었는지 보이고 변경 사항은 입력하는 즉시 나타납니다. 페이지가 잠잠해지면 Folio가 커밋하며, 편집한 사람이 작성자로 기록됩니다.
- **IDE 없는 Docs as code.** 제품 저장소의 `docs/` 폴더를 스페이스로 만들 수 있습니다. 브라우저에서 편집하고 개발자는 `git pull`로 커밋을 읽습니다.
- **오프라인 지원.** 열어 본 페이지와 화이트보드는 연결 없이도 편집할 수 있고, 오프라인에서 만든 새 페이지도 곧바로 트리에 나타납니다.
- **문서, 다이어그램, 표, 화이트보드.** 실시간 Markdown과 소스 보기, 시각적으로도 코드로도 편집하는 Mermaid 다이어그램, 데이터 표, Excalidraw 화이트보드를 제공합니다.
- **그래프, 아티팩트, 문서 미리보기.** Obsidian 캔버스와 베이스를 Folio에서 페이지로 열 수 있고, Claude 아티팩트와 Cursor 캔버스도 게시할 수 있습니다.
- **접근 관리.** 역할(뷰어, 편집자, 관리자), 페이지 단위 제한, 그룹, 통합 로그인, 감사 로그를 지원합니다.
- **스페이스를 웹사이트로 게시.** 읽기 전용 사이트로 게시하고 검색과 Ask AI를 제공할 수 있습니다.
- **Folio AI.** 팀의 페이지를 근거로 출처와 함께 답하는 내장 AI 도우미입니다. 답변이 도움이 되는지 관리자가 확인하는 분석도 있습니다. 직접 발급한 API 키로 사용하며 스페이스마다 전용 에이전트(`.agent`)를 둘 수 있습니다.
- **인터페이스 언어.** 영어, 우크라이나어, 한국어, 일본어, 스페인어, 브라질 포르투갈어, 프랑스어, 독일어를 지원합니다. 일본어, 스페인어, 브라질 포르투갈어, 프랑스어, 독일어는 다음 릴리스에서 제공됩니다([CHANGELOG.md](CHANGELOG.md)의 Unreleased 참고).

짧은 소개 영상도 있습니다(영어, 음성은 합성). [Git에 저장되는 팀 위키](https://youtu.be/tm1xB9x9HeY), [MCP로 AI 에이전트가 위키를 업데이트하는 모습](https://youtu.be/3ORtBgYlIeY)을 확인해 보세요.

---

## 에이전트를 위한 설계

Folio는 팀을 위한 LLM 위키입니다. 에이전트가 Markdown 페이지로 위키를 가꾼다는 패턴을, 공유되고 Git에 저장되며 접근 권한, 변경 이력, MCP 서버를 갖춘 형태로 구현했습니다. 사람이 쓴 내용과 에이전트가 배운 내용이 같은 페이지에 모여 팀의 공유 세컨드 브레인이 됩니다. 더 알아보기: [사람과 AI 에이전트](https://foliowiki.online/people-and-ai-agents/).

[![evergreen-it-dev/folio MCP server](https://glama.ai/mcp/servers/evergreen-it-dev/folio/badges/score.svg)](https://glama.ai/mcp/servers/evergreen-it-dev/folio)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-evergreen-it-dev-folio-10654578/badge.svg)](https://www.tensorblock.co/mcp/servers/github-evergreen-it-dev-folio-10654578)


**MCP 서버.** `/mcp`에서 59개의 도구를 제공합니다. 스페이스 목록과 검색, 페이지 읽기·쓰기·이동, 양식 만들기, 데이터 표 조회와 수정, 화이트보드와 Obsidian 베이스 생성·편집, 인터랙티브 아티팩트 게시, 변경 이력과 댓글 읽기·쓰기, 링크 그래프 조회 등을 할 수 있습니다. 개인 액세스 토큰으로 연결하거나, 공급업체 클라우드에서 실행되는 클라이언트(claude.ai, Claude Desktop, ChatGPT)는 OAuth 2.1로 연결합니다. ChatGPT 딥 리서치용으로 `search`와 `fetch`도 있습니다.

```bash
claude mcp add folio --transport http https://wiki.example.com/mcp \
  --header "Authorization: Bearer folio_pat_…"
```

**바로 쓰는 설정.** Claude Code(플러그인과 스킬), Cursor, VS Code, Codex, n8n, Open WebUI, ChatGPT, Claude용 파일이 [integrations/](integrations/)에 있습니다. 자리 표시자가 들어간 설정, 에이전트용 규칙, 단계별 안내를 담고 있습니다. 웹사이트의 가이드도 있습니다: [Folio with Claude](https://foliowiki.online/integrations/claude/?utm_source=github&utm_medium=readme&utm_campaign=repo-ko), [Folio with Claude Code](https://foliowiki.online/integrations/claude-code/?utm_source=github&utm_medium=readme&utm_campaign=repo-ko).

**에이전트 수정 검토.** 스페이스 메뉴의 **AI agents**에서 스페이스 관리자가 **Edit at once**를 **Send edits for review**로 바꿀 수 있습니다. 그러면 API 토큰을 쓰는 `update_page`, `create_page`, `PUT /api/pages/:id`는 제안으로 저장되고, 편집자나 관리자가 검토 목록에서 줄 단위 차이를 확인해 수락해야 페이지가 바뀝니다. Markdown 페이지에만 적용됩니다.

**팀 스킬.** `skill` 태그와 `description` 속성이 있는 페이지는 `list_skills`, `get_skill`, MCP 프롬프트를 통해 연결된 모든 에이전트에 제공됩니다. 팀의 지침을 각자의 컴퓨터에 있는 프롬프트 파일이 아니라 위키에 둘 수 있습니다. 자세한 내용: [docs/TEAM-SKILLS.md](docs/TEAM-SKILLS.md).

**에이전트를 위한 Markdown.** 어떤 페이지든(원하면 하위 페이지 포함) 깔끔한 Markdown을 돌려주는 링크 하나로 만들 수 있습니다. 스크레이핑도 HTML도 로그인 절차도 필요 없습니다.

```bash
curl https://wiki.example.com/share/<token>.md
```

내보내기는 Markdown, YAML, PDF, DOCX, 스페이스 전체 zip을 지원합니다.

claude.ai나 ChatGPT에서는 `https://wiki.example.com/mcp`를 사용자 지정 커넥터로 추가하고 Folio에 로그인한 뒤, 동의 화면에서 `read` 또는 `read` + `write`를 허용합니다. 커넥터는 사용자의 권한으로 동작하며, 쓰기 내용은 사용자의 이름으로 Git에 저장됩니다. 절차: [docs/MCP.md](docs/MCP.md#oauth-connect-from-claudeai--chatgpt).

**안전한 설계.** 토큰이나 OAuth 허용이 소유자보다 큰 권한을 갖는 일은 없고, `read` 토큰으로는 쓸 수 없으며, 관리 작업은 어느 쪽으로도 할 수 없습니다. 자세한 내용: [docs/MCP.md](docs/MCP.md).

---

## Confluence에서 옮기기

Confluence 페이지 하나 또는 트리 전체를 Folio에 지정하면 페이지를 Markdown으로 가져옵니다. 이미지, 코드, 체크리스트도 변환되고 패널은 콜아웃이 됩니다. Confluence Cloud와 온프레미스 설치본의 페이지를 지원하며, Confluence Cloud의 화이트보드는 Excalidraw 보드가 됩니다.

먼저 테스트로 가져오기를 해 보세요. 모든 매크로에 대응하는 기능이 있는 것은 아닙니다. [아직 지원하지 않는 것](docs/LIMITATIONS.md)은 솔직하게 적어 두었습니다.

Markdown만 필요하다면 [Confluence to Markdown 변환기](https://foliowiki.online/tools/confluence-to-markdown/?utm_source=github&utm_medium=readme&utm_campaign=repo-ko)를 사용하세요. 비교: [Folio vs Confluence](https://foliowiki.online/compare/confluence/?utm_source=github&utm_medium=readme&utm_campaign=repo-ko).

Obsidian 캔버스와 베이스는 Folio에서 페이지로 열립니다.

---

## 실행하기

필요한 것은 [Docker](https://docs.docker.com/get-docker/)와 [Git](https://git-scm.com/downloads)뿐입니다.

| 환경 | 방법 |
|---|---|
| 내 컴퓨터 | `docker compose up -d` |
| 서버 또는 VPS | 공개된 이미지로 명령어 하나: [`deploy/vps`](deploy/vps/). 또는 위의 compose 파일에 `--profile https`를 붙이면 자동으로 HTTPS가 적용됩니다 |
| Coolify, Railway, Render, DigitalOcean, Dokploy, CapRover, Easypanel, Portainer, Fly.io, Unraid, Umbrel, CasaOS | [`deploy/`](deploy/)의 준비된 키트를 사용합니다. [One-click and PaaS](docs/INSTALL.md#one-click-and-paas)를 참고하세요 |
| 그 밖의 컨테이너 플랫폼 | `Dockerfile`로 빌드하고 PostgreSQL, Redis, 영구 볼륨을 함께 구성합니다. [요구 사항](docs/INSTALL.md#other-platforms)을 참고하세요 |
| Vercel, Netlify 등 서버리스 호스팅 | 지원하지 않습니다. Folio는 Git 저장소를 디스크에 두고 실시간 연결을 유지하는 상시 실행 서버입니다 |

도메인, HTTPS, 업데이트, 백업: [docs/INSTALL.md](docs/INSTALL.md). 모든 설치 방법: [foliowiki.online/install](https://foliowiki.online/install/?utm_source=github&utm_medium=readme&utm_campaign=repo-ko).

**텔레메트리는 없습니다.** 직접 운영하는 Folio는 사용 정보를 누구에게도 보내지 않습니다. 분석 라이브러리를 불러오지 않고 Folio 개발자나 제3자로 연결도 열지 않습니다. 예외는 공개 데모를 운영하는 사람을 위한 선택 사항(`FOLIO_POSTHOG_KEY`)뿐입니다. 본인의 Sentry 프로젝트로 보내는 오류 보고(`SENTRY_DSN`)도 선택 사항이며, 설정하지 않으면 라이브러리도 연결도 없습니다. 자세한 내용: [docs/INSTALL.md](docs/INSTALL.md#optional-analytics-hook-off-by-default), [docs/INSTALL.md](docs/INSTALL.md#optional-error-reporting-off-by-default).

---

## 제한 사항

아직 지원하지 않는 것은 [docs/LIMITATIONS.md](docs/LIMITATIONS.md)에 솔직하게 정리해 두었습니다. 도입하기 전에 확인해 주세요.

## 문서

- [웹사이트: foliowiki.online](https://foliowiki.online)
- [라이브 데모: demo.foliowiki.online](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-ko) (공용 로그인, 24시간마다 초기화)
- [설치, HTTPS, 업데이트, 백업](docs/INSTALL.md)
- [기능](docs/FEATURES.md)
- [아직 지원하지 않는 것](docs/LIMITATIONS.md)
- [에이전트용 MCP와 REST](docs/MCP.md)
- [팀 스킬: 에이전트용 지침을 위키 페이지로 관리](docs/TEAM-SKILLS.md)
- [Slack과 Microsoft Teams의 링크 미리보기](docs/CHAT-PREVIEWS.md)
- [변경 내역](CHANGELOG.md)

## 개발

```bash
cp .env.dev.example .env
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL, Redis, MinIO
npm install
npm run dev                                      # http://localhost:4871
```

Node.js 22.12 이상(어시스턴트는 22.13 이상)이 필요합니다. 참여 방법은 [CONTRIBUTING.md](CONTRIBUTING.md)를 참고하세요. 기여자가 에이전트라면 [AGENTS.md](AGENTS.md)도 확인하세요.

## 지원과 보안

질문과 버그 신고는 [SUPPORT.md](SUPPORT.md)를 참고하세요. 취약점은 [SECURITY.md](SECURITY.md)에 설명된 방법대로 비공개로 신고해 주세요.

## 라이선스

[MIT](LICENSE)

---

*전체 최신 문서는 영어판([README.md](README.md))에 있습니다. 이 한국어 번역은 최신 내용보다 늦을 수 있습니다.*

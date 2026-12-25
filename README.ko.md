[English](README.md)

# aside-cockpit

**aside-cockpit**은 Aside CLI용 MCP 서버입니다. 클라이언트는 브라우저 작업을 시작하고, 나중에 별도 호출로 결과를 받아볼 수 있습니다.

> **원래 문제:** 클라이언트가 기다리기를 멈췄습니다. 브라우저는 계속 일하고 있었습니다. 다시 물으면 같은 일을 하는 세션이 둘로 늘어나곤 했습니다.
>
> **다시 규정한 문제:** 클라이언트가 기다리기를 멈추기 전에 무엇을 받아야 할까?
>
> **결과:** 같은 세션으로 돌아올 손잡이. `exec`가 세션 ID와 함께 `running`을 돌려주면, 클라이언트는 처음부터 다시 시작하지 않고 그 세션을 확인할 수 있습니다.

```text
없을 때   exec → timeout → retry → 중복 실행 위험
있을 때   exec → running + session_id
          session_inspect(session_id) → 결과 또는 다음 확인까지 기다릴 시간
```

원격 클라이언트에는 Streamable HTTP로, 같은 기기에서는 stdio로 실행합니다. [클라이언트 고르기](#클라이언트) · [도구 아홉 개 보기](#도구)

Aside의 공식 제품이 아닌 개인 프로젝트입니다. TypeScript 핵심 모듈 열 개와 런타임 의존성 세 개, 단위 테스트 스위트가 들어 있으며 Node.js 22.18 이상에서 별도 빌드 없이 바로 실행됩니다.

## 빠른 시작

호스트 기기(macOS, Windows, Linux)에 Node.js 22.18 이상과 `aside` CLI가 필요합니다.

```bash
git clone https://github.com/shinnamu/aside-cockpit.git
cd aside-cockpit
npm install
```

### Streamable HTTP(원격 클라이언트)

기본 설정에서 CLI는 `127.0.0.1:2040`에서 요청을 받으며, 32자 이상의 Bearer 토큰(`ASIDE_COCKPIT_SECRET`)이 필요합니다.

```bash
export ASIDE_COCKPIT_SECRET="$(openssl rand -hex 32)"
node bin/aside-cockpit serve --port 2040
```

- `Authorization: Bearer <secret>` 헤더와 함께 `POST /mcp`(`ASIDE_COCKPIT_PATH`로 변경 가능)로 MCP JSON-RPC 요청을 보냅니다. 로컬 상태 확인은 `GET /health`를 사용합니다.
- 원격 클라이언트에 연결할 때는 Tailscale Funnel이나 TLS 리버스 프록시 뒤에 서버를 두고, 공개 호스트 이름을 `ASIDE_COCKPIT_ALLOWED_HOSTS`에 추가합니다.
- OAuth 2.1이 필요하면 `ASIDE_COCKPIT_SECRET`과 함께 `ASIDE_COCKPIT_OAUTH_ISSUER`를 설정합니다.
- `exec` 호출에 `_meta.progressToken`을 넣으면 Server-Sent Events로 `notifications/progress` 진행 상황을 받아볼 수 있습니다. 넣지 않으면 단일 응답으로 돌아옵니다.
- `--no-auth`는 격리된 loopback 테스트에서만 사용합니다(loopback 외 `--bind`에서는 거부됨). 인증 없는 서버를 터널이나 리버스 프록시로 노출하지 마세요.

### Stdio(로컬 클라이언트)

Aside와 같은 기기에서 도는 로컬 클라이언트라면 공식 `aside mcp` 직결을 먼저 쓰세요(`aside mcp`로 `exec`·`repl`, `aside mcp --memory`로 읽기 전용 메모리·히스토리, `aside mcp --computer-use --app <앱>`으로 앱 단위 네이티브 제어). 로컬에서 `aside-cockpit serve --stdio`는 `session_inspect` 폴링, `idempotency_key` 중복 방지, `ASIDE_COCKPIT_MEMORY_DENY`, `ASIDE_COCKPIT_SESSION_SCOPE=owned`가 꼭 필요할 때만 사용합니다.

```bash
node bin/aside-cockpit serve --stdio
```

```json
{
  "mcpServers": {
    "aside-cockpit": {
      "command": "node",
      "args": ["/path/to/aside-cockpit/bin/aside-cockpit", "serve", "--stdio"]
    }
  }
}
```

### 도구 확인

```bash
node bin/aside-cockpit tools [--json]
```

## 클라이언트

### 상시 개인 에이전트

| 아이콘 | 클라이언트 | 사용 표면 | 완료 알림 | 연결 방식 | 안내(영문) |
| :---: | --- | --- | :---: | --- | --- |
| <img src="https://poke.com/icons/poke-192.png" width="24" height="24" align="top" alt="Poke" /> | **Poke** | iMessage · WhatsApp / Telegram · Poke 앱 | 푸시 | Streamable HTTP(Bearer). 작업 완료 시 `onDone` 푸시 알림과 알림 없는 `callback_reply`를 지원합니다. | [Setup](./integrations/poke/README.md) · [Routine](./integrations/poke/routine.md) · [Recipe](https://poke.com/r/0Yh5f2YWSIr) |
| <img src="https://muse.ai/images/favicon/app-squiggle.svg" width="24" height="24" align="top" alt="Muse" /> | **Muse** | Muse 앱 · `muse.ai` · `muse-code` | 폴링 | Streamable HTTP(Bearer). 인바운드 푸시가 없어 같은 세션 ID로 `session_inspect`를 주기적으로 조회합니다. | [Setup](./clients/muse/README.md) |
| <img src="https://pally.com/brand/app-icon.png?v=2" width="24" height="24" align="top" alt="Pally" /> | **Pally** | iMessage / SMS · `app.pally.com` · 발신 CLI | 푸시(`onDone`) | 인바운드 Streamable HTTP(Bearer 또는 OAuth 2.1)에 `createPallyOnDone` 완료 푸시와 Pally 발신용 OAuth 2.1 CLI를 함께 제공합니다. | [Setup](./clients/pally/README.md) · [CLI](./integrations/pally/README.md) |
| <img src="https://images.ctfassets.net/kftzwdyauwt9/KKSjto3MtJguvsLQsM1Bp/1704a6937d22b1bb3cac38dc5f43f9df/dots-o.svg" width="24" height="24" align="top" alt="ChatGPT dots" /> | **ChatGPT dots** | ChatGPT · Slack · iMessage / RCS | 폴링(`slots.events` 선택) | ChatGPT 계정에 연결한 플러그인을 공유합니다(읽기 전용 호출로 먼저 확인). 코어에 MCP Events 웹훅용 선택형 `slots.events`가 들어 있습니다. | [Setup](./clients/chatgpt/README.md) |
| <img src="https://claude.com/static/duet/app-icon.svg" width="24" height="24" align="top" alt="Claude Duet" /> | **Claude Duet** | `claude.ai/duet` · iOS / Android / Mac | 폴링 | Claude 계정에 추가한 원격 커스텀 커넥터를 그대로 이어받습니다(지역별 제공 범위 적용). | [Setup](./clients/claude/README.md) |
| <img src="https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/27/a8/d5/27a8d53c-df97-7ca5-6ebd-2850badabc86/app-0-0-1x_U007epad-0-0-0-1-0-0-0-85-220.png/128x128bb.png" width="24" height="24" align="top" alt="Grok Bot" /> | **Grok Bot** | Grok Bot 데스크톱 · 모바일 · Slack / Teams | 폴링 | Streamable HTTP(Bearer 또는 OAuth 2.1 + DCR). Grok Bot에 Remote HTTPS 커스텀 커넥터로 추가하고, 같은 세션 ID로 `session_inspect`를 조회합니다. | [Setup](./clients/grok/README.md) |
| <img src="https://www.sauna.ai/apple-touch-icon.png" width="24" height="24" align="top" alt="Sauna" /> | **Sauna** | `app.sauna.ai` · iOS · iMessage / WhatsApp / Slack | 폴링 | Streamable HTTP(OAuth 2.1 + DCR). Sauna Connections에서 연결하고, 같은 세션 ID로 `session_inspect`를 조회합니다. | [Setup](./clients/sauna/README.md) |

### 범용 AI 앱·CLI

| 아이콘 | 클라이언트 | 사용 표면 | 완료 알림 | 연결 방식 | 안내(영문) |
| :---: | --- | --- | :---: | --- | --- |
| <img src="https://chatgpt.com/cdn/assets/startup-v2/optimized/assets/favicon-180x180.9e0103ce69.png" width="24" height="24" align="top" alt="ChatGPT" /> | **ChatGPT** | ChatGPT 웹 · 데스크톱 · 모바일 | 폴링(`slots.events` 선택) | ChatGPT 플러그인에 Streamable HTTP(OAuth 2.1 + DCR)로 추가(웹에서 등록 후 플랜·모드에 따라 웹·데스크톱·모바일·Codex에서 사용), `slots.events` 선택 연결 가능. | [Setup](./clients/chatgpt/README.md) |
| <img src="https://assets-proxy.anthropic.com/claude-ai/v2/assets/v1/c129d018a-BAS7lup1.png" width="24" height="24" align="top" alt="Claude" /> | **Claude** | `claude.ai` · 데스크톱 · 모바일 · Cowork · Claude Code | 폴링 | 원격 커넥터는 Streamable HTTP(OAuth 2.1 + DCR)로 계정에 저장되어 웹·데스크톱·모바일(iOS/Android)·Cowork·로그인한 Claude Code에 동기화됩니다. 같은 기기 로컬 Claude Code·Desktop은 공식 `aside mcp` 직결을 권장합니다. | [Setup](./clients/claude/README.md) |
| <img src="https://www.gstatic.com/lamda/images/gemini_sparkle_4g_512_lt_f94943af3be039176192d.png" width="24" height="24" align="top" alt="Gemini" /> | **Gemini** | Gemini 앱 / Gemini Agent · Antigravity CLI(원격) | 폴링 | 웹에서 커스텀 앱(HTTPS + OAuth 2.1 + DCR)으로 등록하면 모바일에서도 쓸 수 있고(계정·지역 제공 조건 적용), 원격 Antigravity CLI는 `agy mcp add`로 HTTP 연결합니다(같은 기기는 공식 `aside mcp` 권장). | [Setup](./clients/gemini/README.md) |
| <img src="https://grok.com/images/apple-touch-icon.png" width="24" height="24" align="top" alt="Grok" /> | **Grok** | `grok.com` · iOS / Android | 폴링 | `grok.com`(**Settings → Connect Apps**)에서 Custom MCP(Streamable HTTP, Bearer)로 연결하고, 같은 세션 ID로 `session_inspect`를 조회합니다. | [Setup](./clients/grok/README.md) |

표준 Streamable HTTP(Bearer·OAuth 2.1)나 로컬 `stdio`를 지원하는 다른 MCP 클라이언트(Perplexity, Mistral Vibe, Manus, Cursor, Codex CLI, Raycast 등)도 별도 어댑터 없이 위의 [빠른 시작](#빠른-시작) 설정으로 바로 연결할 수 있습니다. Aside와 같은 기기에서 실행하는 로컬 CLI는 원격 HTTP나 `aside-cockpit`의 세션·메모리 격리 기능이 필요한 경우가 아니면 공식 `aside mcp` 직결이 기본입니다.

서버는 기본 설정에서 최대 20초 동안 작업이 끝나기를 기다립니다. `running`이 돌아오면 세션 ID를 보관해두고 `poll_after_sec`에 지정된 초만큼 기다린 뒤 다시 확인합니다. 내장 완료 푸시는 Poke(`integrations/poke/serve.ts`)와 Pally(`aside-cockpit/pally`의 `createPallyOnDone`)에서 쓸 수 있고, 코어에는 MCP Events 웹훅용 선택형 `slots.events` 훅이 들어 있습니다. [요청 흐름 보기](#동작-방식)

## 기본 안전장치

- 실행 권한: 기본값은 `guard`이며, 읽기 전용 모드가 아닙니다. `exec`는 로그인된 사이트의 데이터를 바꿀 수 있습니다. 새 작업 실행을 막으려면 `ASIDE_COCKPIT_TOOLS`에서 `exec`를 빼고, 브리지가 만든 세션만 다루려면 별도 상태 디렉터리와 함께 `ASIDE_COCKPIT_SESSION_SCOPE=owned`를 설정하세요. `full-access`는 신뢰하는 클라이언트에만 사용합니다.
- HTTP: CLI와 `startHttp` 라이브러리 모두 `Host`와 `Origin` 헤더를 검사하고(`ASIDE_COCKPIT_ALLOWED_HOSTS`가 비어 있으면 거부), loopback `--no-auth`가 아니면 32자 이상의 `ASIDE_COCKPIT_SECRET` 인증을 요구합니다. OAuth 2.1을 켜도 사용자 동의를 확인하려면 `ASIDE_COCKPIT_SECRET`이 필요합니다. URL에는 비밀값을 넣지 않습니다.
- 메모리와 도구 범위: `memory_search`와 `memory_read`는 기본으로 꺼져 있습니다. 켜면 `ASIDE_COCKPIT_MEMORY_DENY`가 정확한 토큰 일치 방식으로 민감 경로를 차단하고(예: `tax`는 `tax-2026.md`와 `tax/notes.md`를 막지만 `taxes.md`는 일치하지 않음), 경로가 없는 검색 결과는 버립니다. `ASIDE_COCKPIT_TOOLS`는 호출 가능한 도구만 제한하며 세션 소유권은 제한하지 않으므로, 세션 격리가 필요하면 `ASIDE_COCKPIT_SESSION_SCOPE=owned`를 함께 설정하세요.
- 세션 기록: `inflight.json`에는 실행 메타데이터, SHA-256 프롬프트 해시, 정제된 오류 메시지·코드만 저장하며 원본 프롬프트나 답변은 남기지 않습니다. Aside 자체 세션 기록은 Aside가 따로 관리합니다.

프록시 헤더, 자식 프로세스 설정, OAuth 2.1 세부 사항과 취약점을 비공개로 제보하는 방법은 [SECURITY.md](./SECURITY.md)를 참고하세요.

## 도구

서버는 도구 아홉 개를 제공합니다. 메모리 접근은 기본으로 꺼져 있으며, `ASIDE_COCKPIT_TOOLS`로 노출 범위를 줄일 수 있습니다.

| 도구 | 역할 |
| --- | --- |
| `exec` | 로그인된 사이트에서 브라우저 에이전트를 실행하거나 기존 세션을 이어감(`queue`, `steer`, `resume`, 선택 `profile_id`, 기본 대기 20초, 단일 CLI 호출 최대 45초, SHA-256 및 `idempotency_key` 중복 방지) |
| `browser_profiles` | 설정된 호스트의 브라우저 프로필 목록 조회(`exec`에 `profile_id` 전달용) |
| `session_list` | 최근 활동 순으로 실행 중·최근 세션 목록 조회 |
| `session_inspect` | 상태, 최신 답변(`offset`/`max_chars`로 기본 16,000자 단위 분할), 오류, 대기열 수 조회(`running`이면 최대 `wait_sec`초 동안 상태가 바뀌기를 기다림, 기본 `12`, 최대 `25`, 즉시 조회 `0`) |
| `session_stop` | 실행 중인 세션 중지 |
| `memory_search` | Aside 사용자 메모리 노트 검색(OR 조건 쿼리 1~3개) |
| `memory_read` | `memory_search`에서 찾은 경로의 메모리 노트 읽기(긴 노트는 `offset`/`limit` 지원) |
| `history_search` | 기록된 데스크톱·브라우저 활동 검색 |
| `history_read` | 기록된 활동과 요약을 ID로 읽기 |

## 동작 방식

```text
MCP client ──► aside-cockpit (HTTP / stdio) ──► aside CLI (exec / session / memory / history)
                     │
                     └──► 선택 확장: onDone 훅 · slots (예: Poke)
```

일반적인 호출 흐름:

```jsonc
// 1. 브라우저 작업 시작 (기본 timeout_sec 20초 내 응답 대기)
exec({ "prompt": "Check current billing status on example.com", "idempotency_key": "billing-check-1" })

// 2. 제한 시간 안에 안 끝나면 타임아웃 대신 status="running" 반환
{ "status": "running", "session_id": "sess_...", "poll_after_sec": 15, "next": "Call session_inspect(session_id) after waiting; do not re-run exec for this task." }

// 3. session_inspect로 이어서 조회 (기본 12초 롱폴링, 16,000자 초과 답변은 분할)
session_inspect({ "session_id": "sess_...", "offset": 0, "max_chars": 16000 })
```

## 설계 경계와 한계

- 숨겨진 지시 없음: 코어는 클라이언트에 별도 행동 지시를 넣지 않습니다. CLI 위에 시간 제한, 재시도 처리, 세션 제어만 얹습니다.
- 엄격한 스키마: 핵심 도구 아홉 개 모두 알 수 없는 인자를 거부합니다(`additionalProperties: false`). 도구 실행 전 거부된 호출에 대해 HTTP 로그는 인자 값 대신 도구 이름, 인자 키, 정제된 오류 메타데이터를 기록합니다.
- 단일 호스트: 프로세스당 `ASIDE_COCKPIT_HOST` 하나만 다룹니다(기본값 `local`). 장애가 나도 다른 호스트로 자동 전환하지 않습니다.
- 폴링, 시간 상한과 동시성: `timeout_sec`(기본 `20`, 최대 `45`)은 개별 `aside exec` 또는 `session resume` CLI 호출의 대기 상한입니다. 기존 `session_id`를 이어갈 때는 사전 `session inspect`(최대 `15`초)와 필요 시 `queue`/`steer` 전환(최대 `15`초)이 붙어 전체 응답 시간은 `45`초를 넘길 수 있습니다. `onDone`은 `ASIDE_COCKPIT_WATCH_MS`(기본 `10000`ms) 간격으로 완료된 백그라운드 세션을 감지하며, 폴링 전용 HTTP·`stdio`에서도 `session_inspect` 시 종료 상태를 반영하고 오래된 기록을 자동 정리합니다. HTTP는 전체 동시 요청 수(`maxInflight`, 기본 `16`)를 제한하며, `exec`에만 적용되는 별도 상한은 없습니다. `idempotency_key`는 새 `exec` 시작의 중복만 막으며, `session_id`가 포함된 호출은 바로 `queue`, `steer`, `resume`으로 이어집니다.

## 구조

`src/` 바로 아래에 모듈 열 개가 있습니다. 이름은 모두 한 단어입니다.

`aside`, `cli`, `config`, `http`, `inflight`, `log`, `parse`, `run`, `server`, `stdio`.

## 참고

<details>
<summary>확장(라이브러리 API: onDone, slots, promptPrefix)</summary>

코어를 수정하지 않고 패키지를 라이브러리로 불러와 확장할 수 있습니다.

1. `onDone` 훅: `createAside`와 `startHttp`에 전달합니다. 동기 완료(`backgrounded: false`)와 백그라운드 감지 완료(`backgrounded: true`) 모두에서 호출됩니다. `false`를 반환하면 백그라운드 항목을 재시도 대기 상태로 남깁니다.
2. `slots`(`tools`, `instructions`, `events`): `createServer`, `startHttp`, `startStdio`에 전달해 사용자 지정 MCP 도구, 추가 서버 설명, 또는 MCP Events 웹훅용 선택형 `events` 핸들러(`list`, `subscribe`, `unsubscribe`)를 덧붙입니다.
3. `promptPrefix` 옵션: `createAside`(또는 `runCli` `CliDeps`)에 전달해 들어오는 `exec` 프롬프트 앞에 `[poke]` 같은 출처 태그를 붙입니다.

```js
import { createAside } from 'aside-cockpit/aside';
import { loadConfig } from 'aside-cockpit/config';
import { startHttp } from 'aside-cockpit/http';
import { Inflight } from 'aside-cockpit/inflight';
import { createLog } from 'aside-cockpit/log';
import { createRunner } from 'aside-cockpit/run';

const config = loadConfig(process.env, { port: 2040, permission: 'guard', noAuth: false });
if (config.secret.length < 32) {
  throw new Error('Set ASIDE_COCKPIT_SECRET (>= 32 chars)');
}
const logger = createLog({ logPath: config.logPath });
const inflight = new Inflight(config.inflightPath);
const onDone = async (event) => {
  if (event.backgrounded) console.error('completed:', event.session_id, event.status);
};
const core = createAside({ config, runner: createRunner(process.env), inflight, logger, onDone });

await startHttp({ core, config, inflight, logger, onDone, slots: { tools: [], instructions: '' } });
```

</details>

<details>
<summary>환경 변수(ASIDE_COCKPIT_*)</summary>

CLI 시작 시 읽는 설정입니다.

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `ASIDE_COCKPIT_PERMISSION` | `guard` | Aside 실행 권한(`guard` 또는 `full-access`) |
| `ASIDE_COCKPIT_HOST` | `local` | 대상 Aside 호스트 ID 또는 `local` |
| `ASIDE_COCKPIT_ACCOUNT`, `ASIDE_COCKPIT_PROFILE` | 미설정 | 기본 Aside 계정 및 브라우저 프로필 ID |
| `ASIDE_COCKPIT_MODEL`, `ASIDE_COCKPIT_EFFORT`, `ASIDE_COCKPIT_SPEED` | 미설정 | `exec`용 모델, 추론 강도(예: `high`, `ultrabrowse`), 속도(`default`, `fast`, `ultrafast`) 지정 |
| `ASIDE_COCKPIT_INCOGNITO` | `false` | `true`로 설정하면 `aside exec --incognito`(시크릿 창 비공개 실행) 전달 |
| `ASIDE_COCKPIT_TIMEOUT_SEC`, `ASIDE_COCKPIT_MAX_TIMEOUT_SEC` | `20`, `45` | 개별 CLI `exec`/`resume` 호출의 동기 대기 시간과 상한(호출당 최대 `45`초; 기존 `session_id` 조회+이어가기는 단계가 합산될 수 있음) |
| `ASIDE_COCKPIT_PORT`, `ASIDE_COCKPIT_BIND` | `2040`, `127.0.0.1` | HTTP 서버 포트와 바인드 주소 |
| `ASIDE_COCKPIT_PATH` | `/mcp` | HTTP MCP 엔드포인트 경로(리버스 프록시용, 경로에 비밀값 금지) |
| `ASIDE_COCKPIT_SECRET`, `ASIDE_COCKPIT_NO_AUTH` | 미설정, `false` | 32자 이상 Bearer 토큰 또는 격리된 loopback 전용 `--no-auth`(터널 노출 금지) |
| `ASIDE_COCKPIT_OAUTH_ISSUER` | 미설정 | 선택형 OAuth 2.1 발급자 URL(`https://...` 또는 loopback `http://...`), `ASIDE_COCKPIT_SECRET` 필요, discovery·DCR·PKCE `S256` 활성화 |
| `ASIDE_COCKPIT_OAUTH_RESOURCE` | `<issuer><mcpPath>` | OAuth 2.1 보호 리소스 식별자 재정의 |
| `ASIDE_COCKPIT_OAUTH_STATE_PATH` | `<stateDir>/oauth.json` | 등록된 OAuth 클라이언트와 SHA-256 토큰 해시 저장 경로(`0600`) |
| `ASIDE_COCKPIT_ALLOWED_HOSTS` | `127.0.0.1,localhost` | 쉼표로 구분된 허용 `Host`·`Origin` 호스트 목록(비어 있으면 거부) |
| `ASIDE_COCKPIT_ALLOW_MEMORY` | `false` | `true`로 설정하면 `memory_search`와 `memory_read` 활성화 |
| `ASIDE_COCKPIT_MEMORY_DENY` | `credentials,password,secret,token,tax,bank,iban,passport,visa,billing,invoice,payroll,finance` | `memory_search`·`memory_read`에서 차단할 민감 키워드 목록(정확한 토큰 일치 기준, 예: `taxes`는 `tax`와 불일치; 활성화 시 경로 없는 검색 결과도 제외; `none`으로 해제) |
| `ASIDE_COCKPIT_TOOLS` | 미설정 | 쉼표로 구분된 MCP 도구 허용 목록(비어 있거나 알 수 없는 이름이면 시작 거부; 도구만 제한하며 세션 소유권은 제한하지 않음) |
| `ASIDE_COCKPIT_SESSION_SCOPE` | `unrestricted` | `owned`로 설정하면 이 브리지가 만든 세션(`session-owners.json`)으로만 조회·목록·이어가기·중지 접근을 제한합니다. 브리지마다 별도의 `ASIDE_COCKPIT_STATE_DIR`을 사용하세요. |
| `ASIDE_COCKPIT_AGENT` | 미설정 | 사이드바 출처 아이콘용 `aside exec --agent` 호출자 앱 이름(예: `claude-code`, `chatgpt`, `grok-bot`, `muse`, `antigravity`, `hermes`, `other`) |
| `ASIDE_COCKPIT_PROMPT_PREFIX` | 미설정 | 들어오는 `exec` 프롬프트 앞에 붙일 태그(예: `[muse]`) |
| `ASIDE_COCKPIT_WATCH_MS` | `10000` | 백그라운드 완료 감지 폴링 간격(ms) |
| `ASIDE_COCKPIT_ASIDE_BIN` | `~/.local/bin/aside`(있으면), 없으면 `PATH`의 `aside` | `aside` CLI 바이너리 경로 |
| `ASIDE_COCKPIT_STATE_DIR` | `~/.local/state/aside-cockpit` | 기본 상태 디렉터리 |
| `ASIDE_COCKPIT_LOG_PATH`, `ASIDE_COCKPIT_ALERTS_PATH`, `ASIDE_COCKPIT_INFLIGHT_PATH` | 상태 디렉터리 내부 | JSONL 로그, 알림 로그, `inflight.json` 경로 |

</details>

## 범위와 수명

`aside-cockpit`은 로컬 `stdio` 프로세스를 띄울 수 없는 원격 MCP 클라이언트(`2025-11-25`)를 위해 공식 `aside` CLI 위에 얹은 비공식 개인용 브리지입니다.

본인의 기기와 본인의 Aside 플랜·계정에서 쓰기 위한 도구이며, 다중 사용자 호스팅이나 Aside 공식 Remote Control 릴레이를 대체하려는 목적이 아닙니다.

아래 세 가지는 Aside 팀의 로드맵이 아니라 이 프로젝트 스스로 정한 은퇴 기준입니다.

1. 긴 작업 처리: 네이티브 비동기 작업 핸들과 폴링 지원(MCP `2026-07-28` `io.modelcontextprotocol/tasks` 방향)
2. 호출자 식별이 포함된 원격 인증 MCP: 요청별 호출자 출처(`io.modelcontextprotocol/clientInfo` / `--agent`)를 지원하는 공식 원격 MCP 또는 SDK
3. 최소 권한 메모리 접근: `aside mcp --memory`의 범위 제한 읽기 지원

## 관련 프로젝트

- [aside-routines](https://github.com/shinnamu/aside-routines): Aside Browser 예약 루틴을 Slack 채널 카드·소유자 잠금 버튼 답글·읽기 전용 App Home으로 잇는 비공식 Socket Mode 앱
- [aside-background-jobs](https://github.com/hdob-macko/aside-background-jobs): 공식 `aside mcp`(`repl`과 상위 도구 유지)를 Unix 소켓으로 감싸고 서명된 아웃박스 웹훅을 제공하는 멀티 호스트 백그라운드 작업 서비스
- [Glama MCP 서버 디렉터리](https://glama.ai/mcp/servers/shinnamu/aside-cockpit): `aside-cockpit` 도구 목록과 품질 점수를 확인할 수 있는 디렉터리 페이지

## 라이선스

[MIT](LICENSE). 제3자 제품 이름과 아이콘은 각 소유자에게 귀속됩니다.

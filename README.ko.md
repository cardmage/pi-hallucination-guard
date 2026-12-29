# pi-hallucination-guard

> 이 레포의 코드는 AI로 생성했으며, 사람이 코드를 검토하지 않았습니다.

![AI generated, not reviewed by a human](https://img.shields.io/badge/AI%20generated-not%20reviewed%20by%20a%20human-orange)

[English](./README.md) | 한국어

에이전트의 답변이 **근거로 든 URL이 올바른지** 확인하는 [Pi](https://pi.dev) 확장입니다. 두 단계로 검사합니다.

1. **URL이 실재하는가** — HTTP뿐 아니라 `gh`(GitHub·GitHub Enterprise), Jira·Confluence REST API, 사용자 지정 명령, 로그인된 브라우저, 그리고 대화 안에서 에이전트가 도구(MCP 포함)로 이미 읽은 결과를 사용합니다. 사내망처럼 `curl`로는 안 열리는 주소도 확인할 수 있습니다.
2. **그 페이지에 인용한 내용이 실제로 있는가** — 구독 중인 프로바이더의 가장 저렴하고 빠른 모델(예: Haiku, Flash)이 페이지의 관련 구간을 읽고 판정합니다.

검사에 걸리면 에이전트에게 무엇이 틀렸는지 알려주고 답변을 다시 쓰게 하거나(`rewrite`, 기본값), 사용자에게 경고만 표시합니다(`warn`).

```
✗ https://github.com/nodejs/undici/blob/main/docs/api/ProxyAgent.md — does not exist: GitHub API 404
✗ https://github.com/nodejs/undici/releases/tag/v4.7.0 — the page does not say this: 릴리스 노트에 EnvHttpProxyAgent 추가 언급이 없음
```

## 설치

```bash
pi install npm:pi-hallucination-guard
```

설치하지 않고 한 세션에서만 써 보려면:

```bash
pi -e npm:pi-hallucination-guard
pi -e ./            # 로컬 체크아웃에서
```

**Node.js ≥ 22.19.0** (Pi와 동일). Windows, macOS, Linux를 지원합니다. 설정 파일 없이 바로 동작합니다.

## 동작 방식

에이전트 실행이 정상 종료되는 시점(`agent_before_settle`)에 마지막 답변의 URL을 모두 병렬로 검사합니다.

### 1단계: 실재 확인

URL마다 그 주소를 실제로 볼 수 있는 방법을 순서대로 고릅니다.

| 순서 | 방법 | 대상 | 비고 |
|---|---|---|---|
| 0 | **대화 컨텍스트** | 에이전트가 이번 세션에서 도구로 읽은 URL, 도구 결과에 나온 URL, 사용자가 준 URL | 지어낸 URL이 아니므로 아래 방법이 404·로그인 벽을 만나도 실재하는 것으로 봅니다. 아래 방법으로 본문을 읽을 수 없으면 도구 결과가 2단계의 본문이 됩니다(단, 도구 결과는 잘렸을 수 있으므로 "모순"만 실패로 보고 "내용 없음"은 통과). MCP로만 접근 가능한 사이트는 이 경로로 검증됩니다. |
| 1 | **사용자 지정 명령** (`commands`) | 설정한 호스트 | SSO 스크립트, MCP 클라이언트 CLI 등 무엇이든 연결 |
| 2 | **브라우저** (`browser.hosts`) | 설정한 호스트 | 로그인된 Chrome/Edge 프로필로 읽음 |
| 3 | **GitHub API** | `github.com`, `gist.github.com`, `raw.githubusercontent.com`, `github.hosts`의 Enterprise 호스트 | `gh auth token`(또는 `GH_TOKEN`)으로 인증. 비공개 저장소·이슈·PR·파일·커밋·릴리스 확인 |
| 4 | **Jira / Confluence API** | `*.atlassian.net`, `/browse/KEY-1`, `/display/SPACE/Title`, `pageId=` 등의 URL | `atlassian.sites`에 등록한 호스트에만 토큰 전송. 공개 인스턴스는 익명으로 조회 |
| 5 | **공개 API** | npm, Stack Overflow/Stack Exchange, YouTube | 봇을 403으로 막거나 없는 영상에 200을 주는 사이트 |
| 6 | **HTTP GET** | 나머지 전부 | 프록시·사내 CA 지원 |
| + | **브라우저 폴백** | 위 결과가 "로그인 필요"·403·429일 때 | `browser.enabled`, `browser.fallback`이 켜져 있을 때만 |

판정은 세 가지입니다.

- **exists** — 2xx, API 200, 컨텍스트 증거
- **missing** (실패) — 404·410, DNS에 없는 호스트, soft 404, API의 "없음" 응답
- **unknown** (통과, "미확인"으로 표시) — 401·403·429·5xx, 타임아웃, 로그인 페이지로 리다이렉트된 경우. 로그인 페이지를 본문으로 착각하지 않습니다.

검사하지 않는 주소: `localhost`·사설 IP·`*.local`·`*.internal`·`*.corp`·`*.lan` 등 내부 호스트(단, 위 1~4번 방법이 **설정된** 호스트는 검사), RFC 2606 예시 도메인(`example.com` 등), `bypassDomains`, 코드 블록 안의 URL.

URL은 모델이 쓴 것이므로 믿지 않습니다. 공개 URL이 내부 주소로 리다이렉트되거나 사설 IP로 해석되면 따라가지 않고 "미확인"으로 처리합니다(설정에 적은 호스트는 예외). 리다이렉트는 홉마다 검사하며, 인증 헤더는 다른 출처로 넘기지 않습니다.

### 2단계: 내용 확인

실재하고 본문을 읽을 수 있는 URL마다 작은 모델을 한 번 호출합니다.

- **무엇을 주장했는가**: URL이 들어 있는 문장·목록 항목·표의 행을 뽑고, 해당 인용은 `⟦CITED⟧`, 같은 문단의 다른 인용은 `⟦other⟧`로 표시합니다. `[1]`, `[^1]` 같은 각주 번호는 본문에서 그 번호가 붙은 문장으로 되짚어 갑니다. "출처:" 목록처럼 주장 없이 나열된 링크는 "해당 주제의 페이지가 맞는가"만 봅니다.
- **페이지의 어디를 보는가**: 본문이 `grounding.maxChars`(기본 24,000자)보다 길면 주장과 겹치는 숫자·식별자·단어가 많은 구간을 골라 보냅니다. 한국어 답변과 영어 문서처럼 언어가 달라도 숫자와 식별자로 찾습니다.
- **에이전트가 직접 작업한 이슈·PR은 판정하지 않습니다**: 이 세션에서 에이전트가 만들거나, 수정·머지하거나, 코멘트를 남긴 항목(`gh`, `glab`, MCP 도구)에 대한 설명은 인용이 아니라 자기 작업 보고이므로 주소가 있는지만 확인합니다.
- **판정**: `SUPPORTED` / `CONTRADICTED`(다르게 적혀 있음) / `NOT_FOUND`(그 내용이 없음) / `UNRELATED`(다른 주제) / `UNKNOWN`(판단 불가, 또는 본문이 아니라 로그인·쿠키 벽·오류 페이지인 경우. 통과). 오탐은 재작성 한 번과 멀쩡한 인용의 삭제로 이어지므로, 부정 판정(`CONTRADICTED`·`NOT_FOUND`·`UNRELATED`)은 한 번 더 판정해(일부만 본 페이지였다면 더 넓은 범위 `grounding.retryMaxChars`로) 두 번 모두 부정일 때만 실패로 처리합니다.
- **모델**: `grounding.provider`/`model`을 비워 두면 세션 프로바이더에서 이름에 `haiku`·`flash`·`mini`·`nano`·`lite` 등이 들어간 가장 싼 모델을 자동으로 고릅니다(`enabledModels`가 있으면 그 안에서). 없으면 세션 모델을 씁니다. `/citation-guard status`로 무엇이 선택됐는지 볼 수 있습니다.

### 속도

- 답변이 **스트리밍되는 동안** URL이 나타나는 대로 1단계를 시작하고, 문단이 끝나면 2단계까지 미리 돌립니다. 답변이 끝났을 때는 대개 마지막 문단의 URL만 남습니다.
- URL은 모두 병렬 처리합니다(`http.concurrency`, `grounding.concurrency`).
- 결과는 세션 동안 캐시합니다. 재작성된 답변에서 그대로 남은 인용은 다시 검사하지 않습니다. GitHub·Jira·Confluence 결과와 "없음"으로 나온 주소는 그사이 바뀌었을 수 있어, 도구가 실행되거나 사용자가 메시지를 보낸 뒤에는 다시 조회합니다.
- 전체 예산(`timeoutMs`, 기본 20초)을 넘기면 끝나지 않은 URL은 "미확인"으로 통과시킵니다. 판정 모델이 한 번 실패(레이트 리밋 등)하면 30초 동안 호출하지 않고 통과시킵니다. 검사 때문에 세션이 멈추지 않습니다.
- TUI에서는 검사 중 `Esc`로 건너뛸 수 있습니다.

실측(이 저장소의 `eval/cases.json`, 실제 페이지 39개 URL, 판정 모델 `claude-haiku-5-5`): 정확도·지연은 [측정 결과](#측정-결과) 참고.

## 사내망·로그인이 필요한 사이트

### GitHub / GitHub Enterprise

`gh auth login`이 되어 있으면 추가 설정이 없습니다. Enterprise는 호스트를 등록합니다.

```json
{ "github": { "hosts": ["ghe.corp.com"] } }
```

토큰은 `GH_TOKEN`/`GITHUB_TOKEN`(Enterprise는 `GH_ENTERPRISE_TOKEN`) → `gh auth token --hostname <host>` 순으로 찾습니다. API에 직접 연결할 수 없으면 `gh api`를 실행해 조회합니다. 404는 "없거나, 이 계정에 보이지 않음"으로 보고합니다.

### Jira / Confluence

```json
{
  "atlassian": {
    "sites": [
      { "host": "mycorp.atlassian.net", "email": "me@corp.com", "tokenEnv": "ATLASSIAN_API_TOKEN" },
      { "host": "wiki.corp.com", "tokenEnv": "CONFLUENCE_PAT" },
      { "host": "jira.corp.com", "tokenEnv": "JIRA_PAT" }
    ]
  }
}
```

- `email`이 있으면 Cloud 방식(Basic, 이메일 + API 토큰), 없으면 Server/Data Center의 개인 액세스 토큰(Bearer)입니다.
- 토큰은 **환경 변수 이름**만 적습니다. 설정 파일에 토큰을 직접 적을 수 없습니다.
- 토큰은 `sites`에 적은 호스트(포트가 기본값이 아니면 `"host:port"`로 적음)에 **https**로만 보냅니다. 모델이 만들어 낸 다른 호스트, 다른 포트, `http://` 주소로는 나가지 않습니다.
- 인식하는 URL: `/browse/KEY-123`, `?selectedIssue=KEY-123`, `/projects/KEY/issues/KEY-123`, `/wiki/spaces/SPACE/pages/<id>/…`, `/display/SPACE/Title`, `/pages/viewpage.action?pageId=…`, `/x/<tiny>`.

### MCP 서버로만 읽을 수 있는 사이트

확장 프로그램은 다른 도구를 직접 호출할 수 없으므로, 두 가지 경로로 MCP를 활용합니다.

1. **에이전트가 이미 MCP로 읽은 것은 그대로 증거가 됩니다.** `jira_get_issue({ issueKey: "PROJ-12" })`처럼 URL 없이 식별자만 넘긴 호출도 `…/browse/PROJ-12` 인용과 연결됩니다. 도구 결과가 2단계의 본문으로 쓰입니다.
2. **읽지 않고 인용한 로그인 필요 URL**은 `"unverified": "agent"`로 설정하면, 에이전트에게 "자신의 도구로 직접 열어 확인하고, 못 여는 것은 지우라"고 돌려보냅니다. 에이전트가 MCP로 열어 보면 1번 경로로 통과합니다.

### 사용자 지정 명령

```json
{
  "commands": [
    { "match": ["wiki.corp.com", "*.corp.com/docs"], "command": "corp-fetch", "args": ["{url}"], "timeoutMs": 8000 }
  ]
}
```

- 종료 코드 `0` = 존재(stdout이 본문: 텍스트·마크다운·HTML), `4` = 없음, 그 외 = 판단 불가.
- stdout이 `{"exists": true, "title": "…", "text": "…"}` 형태면 그대로 사용합니다.
- URL은 인자(`{url}`)와 환경 변수 `GUARD_URL`로 전달하며 **셸을 거치지 않습니다**(URL은 모델 출력이므로). Windows에서 `.cmd`/`.bat`는 직접 실행할 수 없으니 `node script.js`나 `.exe`를 쓰세요.

### 브라우저 로그인 (SSO·MFA)

```json
{ "browser": { "enabled": true, "hosts": ["portal.corp.com"] } }
```

```
/citation-guard login https://portal.corp.com/
```

전용 프로필로 Chrome/Edge 창이 열립니다. 로그인한 뒤 창을 닫으면 쿠키가 프로필(`~/.pi/agent/pi-hallucination-guard/browser`)에 남고, 이후에는 같은 프로필의 헤드리스 브라우저가 페이지를 읽습니다(자바스크립트로 그려지는 페이지 포함). `hosts`에 없는 주소도 다른 방법이 "로그인 필요"나 403(봇 차단)을 받으면 브라우저로 다시 시도합니다(`fallback`). 평소 쓰는 브라우저 프로필은 건드리지 않습니다.

### 프록시와 사내 인증서

기본값(`"proxy": "env"`, `"useSystemCa": true`)으로 `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY`를 읽고 OS 인증서 저장소(Windows 인증서 저장소, macOS 키체인, Linux 번들)의 루트 인증서를 신뢰합니다. `"http": { "proxy": "http://proxy.corp.com:8080", "noProxy": [".corp.com"] }`처럼 직접 지정할 수도 있습니다. PAC/WPAD는 자동 감지하지 않습니다.

## 명령

| 명령 | 설명 |
|---|---|
| `/citation-guard` 또는 `/citation-guard status` | 설정, 선택된 판정 모델, `gh`·Atlassian 토큰·브라우저 상태, 마지막 검사 결과 |
| `/citation-guard check` | 마지막 답변을 다시 검사하고 URL별 결과를 모두 표시(재작성 없음) |
| `/citation-guard login <url>` | 브라우저 창을 열어 로그인 |

## 설정

`~/.pi/agent/pi-hallucination-guard.json` (Windows: `%USERPROFILE%\.pi\agent\`, `PI_CODING_AGENT_DIR` 존중). 수정 후 `/reload`. 파일이 없으면 전부 기본값입니다.

```json
{
  "enabled": true,
  "mode": "rewrite",
  "maxRewrites": 1,
  "maxUrls": 20,
  "skipCodeBlocks": true,
  "bypassDomains": [],
  "timeoutMs": 20000,
  "trustContext": true,
  "prefetch": true,
  "unverified": "pass",
  "grounding": {
    "enabled": true,
    "provider": null,
    "model": null,
    "thinking": "off",
    "timeoutMs": 10000,
    "concurrency": 5,
    "maxChars": 24000,
    "retryMaxChars": 60000
  },
  "http": { "timeoutMs": 8000, "concurrency": 12, "userAgent": null, "proxy": "env", "noProxy": [], "useSystemCa": true },
  "github": { "enabled": true, "hosts": [] },
  "atlassian": { "enabled": true, "sites": [] },
  "commands": [],
  "browser": { "enabled": false, "hosts": [], "fallback": true, "executable": null, "profileDir": null, "timeoutMs": 15000 }
}
```

| 키 | 기본값 | 설명 |
|---|---|---|
| `enabled` | `true` | 확장 전체를 켜고 끕니다. |
| `mode` | `"rewrite"` | `"rewrite"`: 실패 내역을 에이전트에게 돌려보내 다시 쓰게 함. `"warn"`: 사용자에게 경고만. |
| `maxRewrites` | `1` | 사용자 프롬프트당 재작성 요청 횟수. 넘으면 경고로 전환. |
| `maxUrls` | `20` | 답변 하나에서 검사할 URL 수. |
| `skipCodeBlocks` | `true` | 코드 블록·인라인 코드 안의 URL은 건너뜀. |
| `bypassDomains` | `[]` | 검사하지 않을 호스트/경로. `"foo.com"`(서브도메인 포함), `"*.foo.com"`, `"github.com/org/repo"`. |
| `timeoutMs` | `20000` | 검사 한 번의 전체 예산. 넘기면 남은 URL은 미확인으로 통과. |
| `trustContext` | `true` | 대화에 이미 나온 URL(사용자 입력·도구 결과)을 실재하는 것으로 인정. |
| `prefetch` | `true` | 답변 스트리밍 중에 검사를 미리 시작. |
| `unverified` | `"pass"` | 확인할 수 없었던 URL 처리. `"pass"`: 조용히 통과. `"warn"`: 사용자에게 표시. `"agent"`: 로그인이 필요한 URL은 에이전트에게 직접 확인하라고 돌려보냄. |
| `grounding.enabled` | `true` | 2단계(내용 확인). 끄면 실재 여부만 확인. |
| `grounding.provider` / `model` | `null` | 판정 모델. `null`이면 싸고 빠른 모델을 자동 선택. |
| `grounding.thinking` | `"off"` | 판정 모델의 thinking 수준. `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` 중 하나. 측정에서는 켜도 정확도 차이가 편차 범위였고 느려지기만 해서 기본값은 `"off"`입니다(아래 측정 결과 참고). 모델이 thinking을 지원하지 않으면 무시됩니다. |
| `grounding.timeoutMs` | `10000` | 판정 호출 하나의 제한 시간. |
| `grounding.concurrency` | `5` | 동시 판정 호출 수. |
| `grounding.maxChars` | `24000` | 첫 판정에 보내는 페이지 글자 수. |
| `grounding.retryMaxChars` | `60000` | 부정 판정을 재확인할 때 보내는 글자 수. `0`이면 재확인하지 않고 첫 판정을 그대로 사용. |
| `http.timeoutMs` / `concurrency` | `8000` / `12` | 요청 하나의 제한 시간, 동시 요청 수. |
| `http.userAgent` | `null` | `null`이면 브라우저와 비슷한 값. |
| `http.proxy` / `noProxy` / `useSystemCa` | `"env"` / `[]` / `true` | 위 "프록시와 사내 인증서" 참고. |
| `github.enabled` / `hosts` | `true` / `[]` | GitHub API 사용 여부, Enterprise 호스트. |
| `atlassian.enabled` / `sites` | `true` / `[]` | Jira·Confluence API 사용 여부, 인증할 사이트. |
| `commands` | `[]` | 사용자 지정 명령 규칙. |
| `browser.*` | 꺼짐 | 브라우저 방식. `executable`·`profileDir`는 `null`이면 자동. |

0.1 설정과의 호환: `verifier.*` → `grounding.*`, `verifyContent` → `grounding.enabled`로 읽습니다. `decider`(로컬 분류 모델로 답변 전체를 판정하던 기능)는 제거되어 무시됩니다.

## 진단

- `PI_HALLUCINATION_GUARD_LOG=<파일>`: 조회(lookup)와 검사마다 JSON 한 줄(URL별 판정, 방법, 소요 시간)을 기록합니다.
- `node scripts/resolve.ts <url>…`: 1단계만 실행해 URL별 결과를 출력합니다.
- `node scripts/excerpt.ts "<URL이 든 답변 문장>"`: 판정 모델이 받게 될 주장과 페이지 발췌를 출력합니다.
- `scripts/e2e.sh "<프롬프트>" [모델]`: 실제 pi로 답변을 받아 가드가 무엇을 했는지 출력합니다.

## 측정 결과

`eval/cases.json`은 실제 페이지(Python·MDN·Kubernetes·Node 문서, arXiv, Wikipedia, GitHub 이슈/파일/릴리스, Apache Jira·Confluence, Stack Overflow, npm, YouTube)를 대상으로 한 31개 답변, 39개 URL입니다. 올바른 인용 17건, 내용이 틀린 인용 16건, 존재하지 않는 URL 6건으로 구성했습니다.

```bash
pi -p --no-session -ne -e scripts/eval-extension.ts "/guard-eval eval/cases.json"
```

| 판정 모델 | 정확도 | 판정 시간 (URL당, 중앙값 / p90) | 답변 하나 전체 (중앙값 / p90) |
|---|---|---|---|
| `anthropic/claude-haiku-5-5` (자동 선택) | 39/39 (3회 연속) | 1.6초 / 2.7초 | 2.6초 / 3.3초 |

- 시간은 스트리밍 중 선행 처리 없이, 답변이 끝난 뒤 페이지를 새로 받아 검사한 경우입니다(한국에서 측정). 실제 세션에서는 스트리밍 중에 대부분 끝나 있습니다.
- 틀린 인용은 두 번 판정하므로(재확인) 올바른 인용보다 오래 걸립니다. 이 세트는 절반이 틀린 인용이라 실제 답변보다 느리게 나옵니다.
- 판정 프롬프트를 고치기 전 버전으로 두 번 돌렸을 때는 76/78(오탐 1, 미탐 1)이었고, 그 오탐이 "비교를 먼저 쓰고 판정" 순서와 부정 판정 재확인을 넣은 이유입니다. 모델 판정이므로 실행마다 결과가 조금 달라질 수 있습니다.
- `antigravity/gemini-3.8-flash`도 초기 프롬프트에서 39/39였지만 판정 시간 중앙값이 3.4초로 더 느렸습니다.

### 어려운 세트와 thinking 수준

`eval/hard.json`은 더 어려운 44개 답변, 47개 URL입니다: 긴 문서(6만~15만 자) 깊숙한 곳의 수치, 같은 페이지의 다른 값과 헷갈리는 주장, 두 사실 중 하나만 틀린 주장, 뒤바뀐 인용, SHOULD/MUST 차이, 지어낸 직접 인용문, 단위 환산이나 열거에서 유도해야 하는 참인 주장. 각 2회(94건), 판정 모델 `claude-haiku-5-5`:

| `grounding.thinking` | 정확도 | 판정 시간 (중앙값 / p90 / 최대) | 호출당 추론 토큰 |
|---|---|---|---|
| `"off"` (기본값) | 93/94 | 2.4초 / 3.0초 / 4.1초 | 0 |
| `"low"` | 94/94 | 2.7초 / 5.3초 / 7.9초 | 108 |
| `"medium"` | 94/94 | 3.6초 / 6.2초 / 8.6초 | 194 |

- thinking으로 달라진 것은 94건 중 1건으로 실행 간 편차 범위이고, 느린 쪽 지연은 두 배가 됩니다. 그래서 기본값은 `"off"`이며, 필요하면 설정에서 올릴 수 있습니다.
- `"off"`의 그 1건(긴 문서에 실제로 있는 인용문을 못 찾음)은 따옴표로 인용한 문구를 코드가 원문에서 직접 찾아 결과를 판정 모델에게 알려주도록 고쳤고, 이후 `"off"` 재실행은 94/94였습니다.
- 이 세트의 실패 사례를 보고 프롬프트를 고쳤으므로, 처음 보는 사례에서는 이보다 낮게 나올 수 있습니다.
- 재현: `GUARD_EVAL_THINKING=low GUARD_EVAL_RUNS=2 pi -p --no-session -ne -e scripts/eval-extension.ts "/guard-eval eval/hard.json"`

실제 pi 실행 예(에이전트 모델 `claude-haiku-4-5`, 도구 없이 "근거 링크 6개 이상"을 요구): 답변의 링크 6개가 전부 문제였습니다 — 존재하지 않는 문서 경로 3개, 실재하지만 전혀 다른 내용의 PR·이슈·릴리스 3개. 답변 종료 1.9초 뒤 6개를 모두 잡아 재작성시켰고, 재작성된 답변은 해당 링크 없이 나왔습니다.

## 한계

- 403으로 봇을 막는 사이트(Medium, LinkedIn 등)는 브라우저 방식을 켜지 않으면 "미확인"으로 통과합니다.
- 로그인 없이 볼 수 없는 주소를 에이전트가 읽지도 않고 인용하면, 그에 맞는 방법(토큰, 명령, 브라우저, `"unverified": "agent"`)을 설정해야 잡을 수 있습니다.
- 2단계는 모델의 판단입니다. 본문이 아주 길어 관련 구간이 발췌에 들지 못하면 놓칠 수 있고, 영상·PDF·이미지처럼 텍스트가 없는 페이지는 실재 여부만 확인합니다.
- 인용이 달리지 않은 문장의 사실 여부는 검사하지 않습니다.

## 개발

```bash
npm test          # vitest (Chrome/Edge가 있으면 브라우저 테스트 포함)
npm run typecheck
npm run check     # 둘 다
```

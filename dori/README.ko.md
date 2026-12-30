[English](README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · **한국어**

<p align="center">
  <img src="skills/dori-mode/assets/dori-avatar.png" alt="Dori" width="120">
</p>

# omo-dori-mode-experimental

Dori 모드는 코딩 에이전트 세션 하나를 늘 켜져 있는 메신저 에이전트로 바꿉니다. 사용자는 Toodo 웹 앱의 Toodo 채팅에서 Dori와 이야기합니다. Dori는 일마다 hc 터미널에 에이전트 세션을 따로 띄워 맡기고, 자기가 띄운 세션을 모두 기억하며, 일이 정말 끝났을 때만 닫습니다. PR이 머지되고, 이슈가 닫히고, 버전이 배포된 다음에요.

스킬(`skills/dori-mode/SKILL.md`와 references)과 bun + TypeScript로 만든 작은 CLI `dori`로 구성됩니다. 아직 실험 단계라 거친 부분이 남아 있어요.

## 설치

Dori는 Toodo의 일부라서 Toodo를 설치하면 Dori도 함께 들어옵니다. macOS나 리눅스에서는:

```sh
curl -fsSL https://toodo.dev/install.sh | bash
```

Windows(PowerShell)에서는:

```powershell
irm https://toodo.dev/install.ps1 | iex
```

스크립트가 실행하는 `toodo init`이 서버와 함께 Dori를 설정해 omo와 hc, Dori가 쓰는 bun을 설치한 뒤 omo를 MCP로 Toodo 서버에 연결하고 서버와 함께 Dori를 시작합니다. 설정이 중간에 멈췄다면 `toodo init`을 다시 실행해 마무리하고, `toodo update`는 최신 릴리스로 Toodo와 Dori를 함께 업데이트합니다. [docs/server.md의 Dori](../docs/server.md#dori)를 참고하세요.

### 기여자용: 소스 체크아웃에서 실행하기

Dori 자체를 고치려면 대신 체크아웃에서 실행합니다.

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Dubusoft/toodo/main/dori/install.sh)"
```

공개 저장소 Dubusoft/toodo(Dori는 그 `dori/` 디렉터리에 있습니다)를 로그인 없이 `~/.toodo/src`에 받고, 스킬을 `~/.agents/skills/dori-mode`에 링크하고, `bun link`로 `dori`를 PATH에 올린 뒤 `dori setup`을 실행합니다. 에이전트가 다른 곳에서 스킬을 읽는다면 `SKILLS_DIR`를 지정하세요.

`dori setup`은 새 GitHub 이슈로 일을 시작할지를 묻고, 원하면 부팅 때 hc 코어와 슈퍼바이저가 뜨도록 systemd 사용자 유닛도 설치합니다(`--advanced`는 모델, 폴더, 나머지 키도 묻습니다). 시스템 단계마다 먼저 묻습니다. 언제든 다시 실행해도 됩니다. 현재 값이 기본값으로 나오고 Enter를 누르면 그대로 둡니다. 파이프로 bash에 넘기면 물어볼 터미널이 없어서 안내만 출력하니 `dori setup`을 직접 실행하세요. 스크립트용: `dori setup --yes [--autostart]`.

그다음 에이전트를 열고 "Dori mode"라고 말하면 됩니다.

## 필요한 것

- [bun](https://bun.sh) 1.3 이상, git
- hc(herdr-core): 리드와 레인이 돌아가는 헤드리스 터미널 런타임 (`curl -fsSL https://releases.herdr.dev/core/install.sh | sh`)
- 스킬을 읽는 코딩 에이전트 ([OmO](https://github.com/code-yeongyu/oh-my-openagent) 기준으로 만들었고, 에이전트 실행 명령은 설정으로 바꿀 수 있습니다)
- Toodo 호스트에 로그인된 [gh](https://cli.github.com)(`gh auth login`, `gh auth setup-git`): 슈퍼바이저가 이것으로 풀 리퀘스트를 열고 읽고 병합하며 이슈를 닫으므로, 그 계정으로 표시됩니다
- 레인을 실행하는 모든 머신의 GitHub용 git·gh 로그인(`gh auth login`, `gh auth setup-git`): 레인은 그 머신의 로그인으로 `git`과 `gh`를 그대로 써서 push, fetch를 하고 풀 리퀘스트를 열며, `dori doctor`가 두 로그인을 모두 확인합니다
- 저장소에 설치한 toodo.dev GitHub App: 웹훅(PR과 CI 알림)만 전달합니다. 배포 버전 확인용 `npm`

호스트 감시는 macOS에서 전부 동작합니다. 리눅스에서는 부하와 디스크만 보고, 메모리와 스왑은 알 수 없음으로 나옵니다.

## 처음 실행하기

아무것도 없는 상태에서 첫 작업이 끝날 때까지:

1. **toodo-server 실행하기.** 호스트에서 toodo-server를 띄우고 웹 앱을 엽니다. 그 안의 Toodo 채팅이 Dori와 이야기하는 곳입니다.
2. **hc를 설치**하고 위의 한 줄 설치를 실행합니다.
3. **설치 확인**: `dori doctor`가 항목마다 OK, WARN, FAIL을 보여 주고, 실패한 항목에는 정확한 해결 방법을 알려 줍니다.
4. **켜기**: `dori-lead` 패인에서 코딩 에이전트를 열고 "Dori mode"라고 말합니다. Dori가 자기 이름을 묻고, Toodo 채팅으로 인사한 뒤 온보딩을 제안합니다.
5. **일 맡기기**: Toodo 채팅에 예를 들어 "acme/app README 오타 고치고 PR 올려 줘"라고 씁니다. hc에 레인을 열고, 앱에 진행 상황을 보여 주고, PR이 머지되면 결과를 태스크에 남기고 레인을 닫습니다.

모니터와 자동 시작까지 포함한 전체 설정 안내는 [`references/setup.md`](skills/dori-mode/references/setup.md)에 있습니다.

## Dori 이름 짓기

Dori는 맨 처음에 자기를 뭐라고 부를지 묻습니다. 그냥 "Dori"도 되고, ShipDori나 WorkDori처럼 끝이 Dori로 끝나는 이름도 됩니다. 여러 개를 함께 돌릴 때 구분하기 좋습니다. 정한 이름은 메시지 끝 서명과 모드 이름에 그대로 쓰입니다. 다음부터는 "ShipDori mode"라고만 하면 다시 켜집니다.

## Dori의 말투

Dori는 사용자의 말투를 따라갑니다. 짧고 편하게, 소문자로 쓰면 그대로 짧고 편하게 답합니다. 어떤 언어로 쓰든 이모지는 쓰지 않습니다. 할 말이 여러 갈래면 긴 글 하나 대신 짧은 메시지 몇 개로 나눠 보내고, 각 메시지는 준비되는 대로 바로 보냅니다. 일부러 뜸을 들이지 않아요. 계속 바뀌는 진행 상황 하나만은 예외라서, 메시지 하나를 그 자리에서 고쳐 갑니다.

## 설정

설정 파일은 `~/.toodo/config.json` 하나이고, 어느 항목이든 빼도 됩니다. 보통 정해 두는 항목은 아래와 같아요.

| 항목 | 뜻 |
|---|---|
| `leadCwd` | 레인이 시작하는 디렉터리이자, 레인이 worktree를 만드는 저장소 |
| `agentCommand` | 에이전트 실행 명령. `{model}`, `{prompt}`가 들어간 argv 목록 |
| `hooks.threadReply` | 선택 사항인 메신저 CLI로, `{thread}`, `{text}`가 들어간 argv 목록입니다. Toodo 작업이 없는 레인의 샌드박스 안내에만 쓰며, 설정하지 않으면 Toodo 채팅의 기본 방에 안내를 보냅니다. |

나머지(시간, 임계값, heavy 슬롯 수)는 기본값으로 충분합니다. 전체 표는 [`references/scripts.md`](skills/dori-mode/references/scripts.md)에 있습니다. `DORI_CONFIG`, `DORI_STATE_DIR`, `DORI_LEAD_PANE` 환경변수를 주면 파일 값 대신 그 값을 씁니다.

리드의 pane은 설정하지 않습니다. 수퍼바이저가 없으면 hc 터미널 `dori-lead`로 열고 `<stateDir>/herdr-panes.json`에 기록합니다. 예전 설정의 `leadPane`은 한 번 그곳으로 옮겨지고 그 뒤로는 무시됩니다. 남아 있는 `leadRuntime` 키는 무시되고, `dori setup --migrate`가 그것과 로컬 러너 `runner-config.json`의 `laneRuntime`을 지웁니다. 터미널 런타임은 hc 하나뿐입니다.

## 온보딩

처음 설정할 때 Dori는 아무것도 읽기 전에 먼저 허락을 구합니다. 어떤 도구를 쓰는지, 무슨 일을 왜 하는지, 사용자와 회사가 어떤 곳인지 알아봐도 되느냐고요. 허락해야만 도구를 하나씩 살펴봅니다. 도구마다 어떤 연동을 쓸지, 그게 무엇을 읽는지 설명하고 따로 묻습니다. 예를 들면 "Gmail과 캘린더를 읽는 CLI로 일정과 메일을 지켜봐도 될까요?" 하는 식입니다. 거절한 도구는 건너뛰고, 거절했다는 사실도 기억합니다.

전 과정은 읽기만 합니다. 알게 된 내용은 그때그때 메모리에 적고, 마지막에 무엇을 알게 됐고 무엇이 아직 비어 있는지 짧게 정리해 줍니다. 자세한 절차는 [`references/onboarding.md`](skills/dori-mode/references/onboarding.md)에 있어요.

## 요청 처리 방식

메시지마다 어떻게 처리할지는 Dori가 스스로 정합니다.

- 질문, 상태 확인, 조회, 몇 번의 도구 호출로 끝나는 작은 수정은 새 세션 없이 바로 처리합니다.
- PR로 끝나는 코드 작업, 여러 단계짜리 일, 오래 걸리거나 나눠서 돌릴 수 있는 일은 레인을 엽니다. 그 저장소를 맡고 있는 쉬는 레인이 있으면 새로 열지 않고 거기에 맡깁니다.
- 메모리, 디스크, pane 수에 여유가 없으면(`dori can-launch`가 HOLD) 새 레인을 열지 않습니다. 일을 대기열에 넣고 이유를 알려 줍니다.
- 새 일은 새 스레드에서 시작합니다. 이어지는 일은 원래 스레드로 돌아가고, 레인이 닫혔으면 예전 세션을 다시 엽니다. 짧은 질문은 물어본 자리에서 답합니다.

## 세션 레지스트리

레인마다 `~/.toodo/state/lanes/` 아래에 JSON 파일이 하나씩 생깁니다. 메신저 스레드와 hc pane, pane과 에이전트 세션 id를 연결하고, 상태(`working`, `done-claimed`, `verified-done`, `not-done`, `closed`)와 그 변화 이력을 남깁니다.

`dori sync`는 이 기록을 실제로 떠 있는 pane과 비교해서 어긋난 곳을 알려 줍니다. 사라진 pane, 바뀐 세션 id, 끝났다는 걸 증명할 방법이 없는 레인 같은 것들입니다. 아무것도 지우지 않습니다. `--write`를 붙이면 찾은 세션 id를 저장합니다.

## 5분 완료 흐름

레인이 끝났다고 알립니다.

```sh
dori claim-done fix-login --evidence "merged acme/app#412 (a1b2c3d)"
```

Dori는 `LANE_DONE_CLAIMED`를 받고, 레인에는 5분 뒤 닫힌다는 메시지가 갑니다. 그 사이에 반대하려면 이렇게 합니다.

```sh
dori object-done fix-login --reason "changelog 항목이 빠졌음"
```

적은 이유가 레인에 그대로 전달되고, 레인은 고친 뒤 다시 완료를 알립니다. 아무도 반대하지 않으면 시간이 지난 뒤 `dori watch`가 레인을 닫습니다. 닫기 전에 `Done =` 신호를 모두 실제로 다시 확인하고, worktree에 원격에 올라가지 않은 커밋, 커밋하지 않은 변경, 추적되지 않은 파일이 있으면 닫지 않습니다. 이때 완료 요청은 이유와 함께 not-done으로 돌아갑니다. 레인에 직접 말을 걸어도 완료 요청이 취소되며, 레인이 답하고 다시 완료를 알릴 때까지 병합도 닫기도 하지 않습니다. watcher를 다시 켜도 5분 시계는 처음부터 다시 세지 않습니다.

### 무엇을 완료로 보나

레인의 `Done =` 줄에는 watcher가 직접 확인할 수 있는 신호를 적습니다.
- PR 머지
- 이슈 종료
- 패키지 버전 배포
- PR로 끝나지 않는 일(로컬 설정, QA, 띄워 둔 서비스)이라면, 종료 코드 0으로 끝나는 명령, 해시나 JSON 값이 맞는 파일, 기대한 상태 코드와 본문으로 응답하는 URL

```
Done = command ["bun","test"] stdout~" 0 fail"; file qa/report.json json:.passed=true; url http://localhost:3000/health body~"ready"
```

watcher는 레인을 닫을 때 셸 없이 이 확인을 직접 다시 돌리고, 레인이 됐다고 한 말을 그대로 믿지 않습니다. 해석할 수 없는 신호는 레인을 띄울 때 거부합니다. 전체 문법은 [`references/sessions.md`](skills/dori-mode/references/sessions.md)에 있어요.

## 명령

| 명령 | 하는 일 |
|---|---|
| `dori launch <key> ...` | brief에 레인 footer를 쓰고, 탭을 열고, 에이전트를 시작하고, 시작 오류를 확인 |
| `dori adopt <key> --pane ID ...` | 이미 돌고 있는 레인을 등록 |
| `dori sync [--write]` | 레지스트리와 실제 pane 비교, 어긋난 곳 표시 |
| `dori claim-done` / `object-done` / `close` | 완료 흐름 |
| `dori pause` / `resume` | 소유자가 기다리라고 할 때: 깨우지 않고, 목표를 멈추고, 진행 중인 턴을 멈춤. 그리고 재개 |
| `dori watch` | 자동 닫기 watcher. 지속 모니터로 돌립니다 |
| `dori freshness [--loop MIN]` | 조용해진 레인을 깨우고, 깨운 뒤에도 조용하면 리드에게 올리고, 마지막 보고를 스레드에 올림 |
| `dori dead-panes [--loop MIN]` | 멈춘 에이전트 pane 보고 |
| `dori guard [--loop MIN]` | 부하, 메모리, 디스크, pane 수 경고, 러너 머신별로도 (러너 샘플 기준, 경고는 `dori status`에 표시) |
| `dori heavy <label> -- <cmd>` | 슬롯이 비고 부하가 낮을 때만 빌드, 테스트, 에뮬레이터 실행 (머신당 하나) |

pane에 보내는 글은 항상 인자 하나로 넘기고 셸 문자열을 거치지 않습니다. 전송 결과는 전달됨 또는 미확인으로 보고합니다.

## 유틸리티

CLI에는 Dori에게 필요한 메신저 기능도 들어 있습니다. `scripts/src/messenger/` 아래 타입이 붙은 모듈로 가져다 쓸 수도 있어요.

| 명령 | 하는 일 |
|---|---|
| `dori send --to REF\|alerts --text X [--file PATH ...]` | Toodo 채팅에 글을 올립니다(`--to alerts`는 기본 방). 글은 쓴 그대로 올리고 비밀값만 가립니다 |
| `dori typing REF [--off]` | Toodo 채팅 채널이나 스레드에 입력 중 표시를 켜거나 끕니다 |
| `dori transcribe <file>` | `hooks.transcribe` 명령으로 음성 메시지를 글로 변환 |
| `dori can-launch` | 레인을 하나 더 열 여유가 있는지 확인 |

명령은 없지만 모듈로 제공되는 기능도 있습니다.
- `typingWhile`: 작업이 도는 동안 입력 중 표시를 띄워 둡니다

## 테스트

CI는 타입 검사만 돌립니다. 테스트는 로컬에서 돌립니다.

```sh
cd skills/dori-mode/scripts
bun install
bun test           # 가짜 hc, git, gh로 동작을 확인하는 테스트
bunx tsgo --noEmit # 타입 검사
```

실제 pane이나 저장소, GitHub는 건드리지 않아요.

## 라이선스

Dori 모드는 Toodo의 일부이며 Toodo와 같은 [MIT 라이선스](../LICENSE)(`MIT`)를 따릅니다.
기여도 같은 라이선스로 받으며, 자세한 내용은 [`CONTRIBUTING.md`](../CONTRIBUTING.md)에
있습니다. 보관된 [Dubusoft/dori-mode](https://github.com/Dubusoft/dori-mode) 레포에 공개된
코드도 MIT 라이선스입니다.

## OmOMeow에서 옮겨 오기

예전 gist로 OmOMeow 모드를 쓰고 있었다면 봇은 그대로 동작합니다. 네 가지만 바꾸면 Dori가 됩니다.

1. **Dori 이름 정하기.** 그냥 "Dori"나 ShipDori, WorkDori처럼 Dori로 끝나는 이름이면 됩니다. 에이전트에게 "이제부터 네 이름은 ShipDori고, 이건 ShipDori mode야"라고 말하세요. 그다음부터는 "OmOMeow mode" 대신 "ShipDori mode"가 모드를 켜는 말이 됩니다.
2. **대화를 Toodo 채팅으로 옮기기.** Dori는 Toodo 채팅에서만 이야기합니다. 예전 봇과 서버는 그대로 두며, Dori는 더 이상 읽지 않습니다.
3. **이 저장소 설치하기.** 위의 한 줄 설치를 실행하고 에이전트에게 "ShipDori mode"라고 말하면, 예전에 붙여 넣던 프롬프트 대신 스킬과 `dori` CLI를 씁니다.
4. **온보딩 하기.** OmOMeow 때 한 적이 없다면 "온보딩 해 줘"라고 하면 됩니다.

기존 스레드, 토픽, 메모리는 그대로 남습니다.

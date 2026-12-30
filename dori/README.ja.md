[English](README.md) · [简体中文](README.zh-CN.md) · **日本語** · [한국어](README.ko.md)

<p align="center">
  <img src="skills/dori-mode/assets/dori-avatar.png" alt="Dori" width="120">
</p>

# omo-dori-mode-experimental

Dori モードは、コーディングエージェントのセッションひとつを常駐型のメッセンジャーエージェントに変えます。あなたは Toodo ウェブアプリの Toodo チャットで Dori と話します。Dori は仕事ごとに hc のターミナルでエージェントセッションを立ち上げて任せ、自分が立ち上げたセッションをすべて覚えておき、仕事が本当に終わったときだけ閉じます。PR がマージされ、issue が閉じ、バージョンが公開されたあとです。

中身はスキル(`skills/dori-mode/SKILL.md` と references)と、bun + TypeScript の小さな CLI `dori` です。実験段階なので、粗いところがあります。

## インストール

Dori は Toodo の一部なので、Toodo をインストールすれば Dori も入ります。macOS か Linux では:

```sh
curl -fsSL https://toodo.dev/install.sh | bash
```

Windows(PowerShell)では:

```powershell
irm https://toodo.dev/install.ps1 | iex
```

スクリプトが実行する `toodo init` がサーバーと一緒に Dori をセットアップし、omo と hc、Dori が使う bun を入れて、omo を MCP で Toodo サーバーにつなぎ、サーバーと一緒に Dori を起動します。セットアップが途中で止まった場合は `toodo init` をもう一度実行すれば完了し、`toodo update` は最新リリースから Toodo と Dori を更新します。[docs/server.md の Dori](../docs/server.md#dori) を参照してください。

### コントリビューター向け: ソースチェックアウトから動かす

Dori 自体を開発する場合は、代わりにチェックアウトから動かします。

```sh
bash -c "$(curl -fsSL https://raw.githubusercontent.com/Dubusoft/toodo/main/dori/install.sh)"
```

公開リポジトリ Dubusoft/toodo(Dori はその `dori/` ディレクトリにあります)をログインなしで `~/.toodo/src` に取得し、スキルを `~/.agents/skills/dori-mode` にリンクし、`bun link` で `dori` を PATH に通してから `dori setup` を起動します。エージェントが別の場所からスキルを読む場合は `SKILLS_DIR` を指定してください。

`dori setup` は新しい GitHub issue で仕事を始めるかどうかを尋ね、希望すれば起動時に hc コアとスーパーバイザーが立ち上がるよう systemd ユーザーユニットも入れます(`--advanced` ではモデル、フォルダー、そのほかのキーも尋ねます)。システムに関わる手順はそれぞれ事前に確認します。何度でも実行し直せます。現在の値がデフォルトとして表示され、Enter でそのまま残ります。パイプで bash に渡すと尋ねる端末がないので案内だけを表示します。その場合は `dori setup` を自分で実行してください。スクリプト向け: `dori setup --yes [--autostart]`。

あとはエージェントを開いて「Dori mode」と言うだけです。

## 必要なもの

- [bun](https://bun.sh) 1.3 以上と git
- hc(herdr-core):リードとレーンが動くヘッドレスのターミナルランタイム(`curl -fsSL https://releases.herdr.dev/core/install.sh | sh`)
- スキルを読み込むコーディングエージェント([OmO](https://github.com/code-yeongyu/oh-my-openagent) 向けに作っていますが、起動コマンドは設定で変えられます)
- Toodo ホストでサインイン済みの [gh](https://cli.github.com)(`gh auth login`、`gh auth setup-git`): スーパーバイザーはこれでプルリクエストの作成、読み取り、マージと issue のクローズを行うため、そのアカウントとして表示されます
- レーンを実行するすべてのマシンに GitHub 用の git と gh のサインイン(`gh auth login`、`gh auth setup-git`): レーンはそのマシンのサインインで `git` と `gh` をそのまま使い、push、fetch、プルリクエストの作成を行います。`dori doctor` が両方のサインインを確認します
- リポジトリにインストールした toodo.dev GitHub App: webhook(PR と CI の更新)を届けるだけです。公開バージョンを確認する `npm`

ホスト監視は macOS ですべて動きます。Linux では負荷とディスクだけを見て、メモリとスワップは不明として扱います。

## はじめての起動

ゼロから最初の仕事が終わるまで:

1. **toodo-server を動かす。** ホストで toodo-server を起動し、ウェブアプリを開きます。その中の Toodo チャットが Dori と話す場所です。
2. **hc をインストール**し、上のワンライナーでインストールします。
3. **インストールを確認**: `dori doctor` が項目ごとに OK、WARN、FAIL を表示し、失敗した項目には正確な直し方を出します。
4. **オンにする**: `dori-lead` ペインでコーディングエージェントを開き、「Dori mode」と言います。Dori は自分の名前を尋ね、Toodo チャットであいさつし、オンボーディングを提案します。
5. **仕事を頼む**: Toodo チャットに、たとえば「acme/app の README のタイポを直して PR を出して」と書きます。hc にレーンを開き、アプリに進捗を表示し、PR がマージされたら結果をタスクに残してレーンを閉じます。

モニターと自動起動を含む設定の全体は [`references/setup.md`](skills/dori-mode/references/setup.md) にあります。

## Dori の名前

Dori は最初に、自分を何と呼べばいいかを聞いてきます。「Dori」のままでもいいし、ShipDori や WorkDori のように Dori で終わる名前でも構いません。複数動かすときに見分けやすくなります。決めた名前はメッセージの署名とモード名にそのまま使われ、次からは「ShipDori mode」の一言で戻せます。

## Dori の話し方

Dori はあなたの話し方に合わせます。短く、くだけた調子で、小文字で書けば、同じように返します。どの言語でも絵文字は使いません。伝えることがいくつかあるときは、長い文章ひとつではなく短いメッセージに分けて送り、それぞれ用意できた時点ですぐに送ります。わざと間をあけることはしません。刻々と変わる進捗だけは例外で、ひとつのメッセージをその場で書き換えていきます。

## 設定

設定はすべて `~/.toodo/config.json` にあり、どの項目も省略できます。たいてい決めておくのは次の項目です。

| 項目 | 意味 |
|---|---|
| `leadCwd` | レーンが始まるディレクトリで、レーンが worktree を作るリポジトリ |
| `agentCommand` | エージェントの起動コマンド。`{model}` と `{prompt}` を含む argv のリスト |
| `hooks.threadReply` | 任意のメッセンジャー CLI（`{thread}` と `{text}` を含む argv リスト）。Toodo タスクのないレーンのサンドボックス通知にのみ使い、設定されていない場合は Toodo チャットのデフォルトルームに通知します。 |

残り(時間、しきい値、heavy スロット数)は既定値で十分です。全項目の表は [`references/scripts.md`](skills/dori-mode/references/scripts.md) にあります。環境変数 `DORI_CONFIG`、`DORI_STATE_DIR`、`DORI_LEAD_PANE` はファイルより優先されます。

リードの pane は設定しません。スーパーバイザーがなければ hc ターミナル `dori-lead` として開き、`<stateDir>/herdr-panes.json` に記録します。古い設定の `leadPane` は一度だけそこへ移され、以後は無視されます。残った `leadRuntime` キーは無視され、`dori setup --migrate` がそれとローカルランナーの `runner-config.json` の `laneRuntime` を削除します。ターミナルランタイムは hc だけです。

## オンボーディング

最初のセットアップで、Dori は何かを読む前にまず許可を求めます。使っているツール、何をなぜやっているのか、あなたと会社がどんなところかを知ってもいいか、と。許可があったときだけ、ツールをひとつずつ見ていきます。ツールごとに、どの連携を使い、それが何を読むのかを説明してから個別に聞きます。たとえば「Gmail とカレンダーを読む CLI で、予定とメールを見守ってもいいですか?」という具合です。断られたツールは飛ばし、断られたことも覚えておきます。

全体を通して読むだけです。わかったことはその都度メモリに書き、最後に、わかったことと足りないところを短くまとめて伝えます。手順の詳細は [`references/onboarding.md`](skills/dori-mode/references/onboarding.md) にあります。

## 依頼の振り分け

メッセージごとの扱いは Dori が自分で決めます。

- 質問、状況確認、調べもの、数回のツール呼び出しで済む小さな修正は、新しいセッションを開かずにその場で片づけます。
- PR で終わるコード作業、何段階もある仕事、長くかかる仕事や並列にできる仕事はレーンを開きます。そのリポジトリを担当していて手が空いているレーンがあれば、新しく開かずにそちらへ渡します。
- メモリ、ディスク、pane 数に余裕がないとき(`dori can-launch` が HOLD)は何も開きません。仕事を待ち行列に入れ、理由を伝えます。
- 新しい仕事は新しいスレッドで始めます。続きの話は元のスレッドに戻し、レーンが閉じていれば記録してあるセッションを開き直します。ちょっとした質問は、聞かれたその場で答えます。

## セッションレジストリ

レーンごとに `~/.toodo/state/lanes/` の下に JSON ファイルがひとつできます。メッセンジャーのスレッドと hc の pane、pane とエージェントのセッション id を結びつけ、状態(`working`、`done-claimed`、`verified-done`、`not-done`、`closed`)とその変化の履歴を残します。

`dori sync` はこの記録を実際に動いている pane と突き合わせて、ずれを教えてくれます。消えた pane、変わったセッション id、完了を証明する手段がないレーンなどです。何も削除しません。`--write` を付けると、見つけたセッション id を保存します。

## 5 分の完了フロー

レーンが完了を申告します。

```sh
dori claim-done fix-login --evidence "merged acme/app#412 (a1b2c3d)"
```

Dori には `LANE_DONE_CLAIMED` が届き、レーンには 5 分後に閉じると伝わります。その間に異議を出せます。

```sh
dori object-done fix-login --reason "changelog の項目が抜けている"
```

理由はそのままレーンに届き、レーンは直してからもう一度申告します。誰も異議を出さなければ、時間が来たところで `dori watch` がレーンを閉じます。閉じる前に `Done =` のシグナルをすべて実際に読み直し、worktree にリモートへ届いていないコミットや未コミットの変更があれば閉じません。その場合、申告は理由付きで not-done に戻ります。レーンに直接メッセージを送ったときも申告は取り消され、レーンが答えてもう一度申告するまで、マージもクローズも行いません。watcher を再起動しても、5 分の時計は最初からにはなりません。

### 何をもって完了とするか

レーンの `Done =` 行には、watcher が自分で確かめられるシグナルを書きます。
- PR のマージ
- issue のクローズ
- パッケージのバージョン公開
- PR で終わらない仕事(ローカルのセットアップ、QA、立ち上げたサービス)なら、終了コード 0 で終わるコマンド、ハッシュや JSON の値が合うファイル、期待どおりのステータスと本文で応答する URL

```
Done = command ["bun","test"] stdout~" 0 fail"; file qa/report.json json:.passed=true; url http://localhost:3000/health body~"ready"
```

watcher はレーンを閉じるときに、シェルを通さずこの確認を自分で実行し直し、レーンの言い分をそのまま信じることはありません。解釈できないシグナルは、レーンの起動時に拒否します。文法の全体は [`references/sessions.md`](skills/dori-mode/references/sessions.md) にあります。

## コマンド

| コマンド | やること |
|---|---|
| `dori launch <key> ...` | brief にレーンの footer を書き、タブを開き、エージェントを起動し、起動エラーを確認 |
| `dori adopt <key> --pane ID ...` | すでに動いているレーンを登録 |
| `dori sync [--write]` | レジストリと実際の pane を比べ、ずれを表示 |
| `dori claim-done` / `object-done` / `close` | 完了フロー |
| `dori pause` / `resume` | オーナーが「待って」と言ったとき: 声かけなし、ゴール一時停止、実行中のターンを止める。そして再開 |
| `dori watch` | 自動クローズの watcher。常駐モニターとして動かします |
| `dori freshness [--loop MIN]` | 静かになったレーンに声をかけ、それでも静かならリードに上げ、最後の報告をスレッドに投稿 |
| `dori dead-panes [--loop MIN]` | 止まったエージェントの pane を報告 |
| `dori guard [--loop MIN]` | 負荷、メモリ、ディスク、pane 数の警告、ランナーマシンごとにも (ランナーのサンプルから、警告は `dori status` に表示) |
| `dori heavy <label> -- <cmd>` | スロットが空いて負荷が低いときだけビルド、テスト、エミュレータを実行 (マシンごとに1つ) |

pane に送る文字列は必ず引数ひとつとして渡し、シェル文字列を通しません。送信結果は「届いた」か「未確認」として報告します。

## ユーティリティ

CLI には、Dori に必要なメッセンジャーまわりの機能も入っています。`scripts/src/messenger/` の型付きモジュールとして取り込むこともできます。

| コマンド | やること |
|---|---|
| `dori send --to REF\|alerts --text X [--file PATH ...]` | Toodo チャットに投稿します(`--to alerts` は既定のルーム)。文字列は書いたとおりに投稿し、秘密の値だけを伏せます |
| `dori typing REF [--off]` | Toodo チャットのチャンネルやスレッドで入力中の表示を出す、または消します |
| `dori transcribe <file>` | `hooks.transcribe` のコマンドで音声メッセージを文字にする |
| `dori can-launch` | もうひとつレーンを開く余裕があるかを確かめる |

コマンドはなくても、モジュールで使える機能もあります。
- `typingWhile`:作業が動いているあいだ入力中の表示を出しておきます

## テスト

CI は型チェックだけを回します。テストはローカルで回します。

```sh
cd skills/dori-mode/scripts
bun install
bun test           # 偽の hc、git、GitHub API で振る舞いを確かめるテスト
bunx tsgo --noEmit # 型チェック
```

テストが本物の pane、リポジトリ、GitHub に触れることはありません。

## ライセンス

Dori モードは Toodo の一部で、Toodo と同じ [MIT ライセンス](../LICENSE)(`MIT`)で提供されます。
コントリビューションも同じライセンスで受け付けます。詳しくは
[`CONTRIBUTING.md`](../CONTRIBUTING.md) を参照してください。アーカイブ済みの
[Dubusoft/dori-mode](https://github.com/Dubusoft/dori-mode) リポジトリで公開されたコードも
MIT ライセンスです。

## OmOMeow からの移行

以前の gist で OmOMeow モードを使っていたなら、ボットはそのまま動きます。次の 4 つを変えれば Dori になります。

1. **Dori の名前を決める。**「Dori」だけでも、ShipDori や WorkDori のように Dori で終わる名前でも構いません。エージェントに「これからきみの名前は ShipDori で、これは ShipDori mode だよ」と伝えてください。それ以降は「OmOMeow mode」ではなく「ShipDori mode」がモードを呼び出す言葉になります。
2. **会話を Toodo チャットに移す。** Dori は Toodo チャットでだけ話します。以前のボットとサーバーはそのまま残り、Dori はもう読みません。
3. **このリポジトリを入れる。** 上の 1 行インストールを実行し、エージェントに「ShipDori mode」と言えば、以前貼り付けていたプロンプトの代わりにスキルと `dori` CLI を使います。
4. **オンボーディングをする。** OmOMeow のときにやっていなければ「オンボーディングして」と言うだけです。

これまでのスレッド、トピック、メモリはそのまま残ります。

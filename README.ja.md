# Folio (foliowiki)

[English](README.md) · [Українська](README.uk.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Español](README.es.md) · [Português (Brasil)](README.pt-BR.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

**人とAIエージェントのためのAI Wikiと共有のセカンドブレイン。NotionやConfluenceに代わるオープンソースです。**
チームのWikiはGitの中にあります。メンバーはブラウザで同時にリアルタイム編集でき、AIエージェントはMCP経由で同じページを読み書きします。セルフホストは1つのコマンドで始められます。

Webサイト: <https://foliowiki.online>

### 👉 [公開デモを試す](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-ja)

インストールもサインアップも不要です。サインイン画面で Sam を選んでください。ログインは共有で、データは24時間ごとにリセットされます。個人情報やAPIキーは入力しないでください。

![Folio: Folio AIが動作するページ、ホワイトボード、データテーブル](docs/images/overview.png)

## クイックスタート

```bash
git clone https://github.com/evergreen-it-dev/folio.git
cd folio
docker compose up -d
```

<http://localhost:4870> を開き、最初のアカウントを作成して書き始めてください。最初のアカウントが管理者になります。初回起動ではアプリケーションをビルドするため、数分かかります。

インストールの前に、まず[公開デモ](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-ja)をお試しいただくこともできます。

---

## なぜ Folio か

- **コンテンツはあなたのものです。** すべてのページは、ご自身で管理するGitリポジトリ内のプレーンなファイルです。エクスポートの手順もロックインもありません。Folioをやめても、ファイルはそのまま残り、どのエディタでも読めます。
- **Wikiに求められる使い方ができます。** リアルタイム共同編集、ページツリー、検索、アクセス権、履歴、共有に対応し、オフラインでも使えます。
- **エージェントは一人前のユーザーです。** 後付けのチャットボットではなく、組み込みのアシスタント、スペースごとの専用エージェント、完全なMCPサーバー、エージェント向けのMarkdownリンクを備えています。
- **ドキュメント、テーブル、ホワイトボード、図、ファイルを1つのツリーに。** ロードマップのテーブルが仕様書の隣に、その隣にアーキテクチャのボード、署名済みPDFが並びます。Obsidianのキャンバスやベースもページとして開け、エージェントが作るインタラクティブなアーティファクトも同様です。
- **ページのつながりが見えます。** スペース全体のグラフと、各ページ横のローカルグラフは、チームがすでに書いているリンクから作られ、閲覧者が開ける内容だけを表示します。
- **チーム向けの機能があります。** グループ、OpenID ConnectとSAML 2.0によるシングルサインオン、SCIMプロビジョニング、監査ログ、子ページに継承されるページ制限を備えています。
- **公開したいものだけを公開できます。** スペースを読み取り専用のWebサイトにでき、検索と、訪問者向けの任意の「Ask AI」を付けられます。公開先はインスタンスのパス、サブドメイン、独自ドメインから選べます。
- **起動は1コマンドです。** 必要なのはDockerだけで、初回起動に設定は要りません。

---

## 主な機能

詳細は[docs/FEATURES.md](docs/FEATURES.md)をご覧ください。

- **Gitファースト。** Gitリポジトリそのものが Wiki です。データベースが持つのはインデックス、アクセス権、ライブ編集の状態だけで、あなたの文章の唯一のコピーにはなりません。ブラウザでページを編集して Sync を押せば実際のGitコミットになり、ターミナルからの変更もページに反映されます。
- **共同編集。** ドキュメント、データテーブル、ホワイトボードを複数人で同時に編集できます。誰がどこにカーソルを置いているかが見え、変更は入力と同時に表示されます。ページが静かになるとFolioがコミットし、編集した人がコミットの作者になります。
- **Docs as code。** 製品リポジトリの `docs/` フォルダをスペースにできます。IDEなしでブラウザから編集し、開発者は `git pull` でコミットを読めます。
- **オフライン対応。** 開いたことのあるページとホワイトボードは、接続がなくても編集できます。オフラインで作成した新しいページもすぐにツリーに表示されます。
- **ドキュメント、図、テーブル、ホワイトボード。** ライブMarkdownとソース表示、Mermaid図(ビジュアルでもコードでも編集可)、データテーブル、Excalidrawのホワイトボードを扱えます。
- **グラフ、アーティファクト、ドキュメントのプレビュー。** ObsidianのキャンバスとベースをページとしてFolioで開けます。ClaudeのアーティファクトやCursorのキャンバスも公開できます。
- **アクセス管理。** ロール、ページ単位の制限、グループ、シングルサインオン、監査ログに対応しています。
- **スペースをWebサイトとして公開。** 読み取り専用のサイトとして公開でき、検索とAsk AIも提供できます。
- **Folio AI。** チーム自身のページを根拠に、出典付きで回答する組み込みアシスタントです。回答が役立っているかを管理者が確認できる分析もあります。ご自身のAPIキーで利用でき、スペースごとに専用エージェント(`.agent`)も置けます。
- **インターフェース言語。** 英語、ウクライナ語、韓国語、日本語、スペイン語、ブラジルポルトガル語、フランス語、ドイツ語に対応しています。日本語、スペイン語、ブラジルポルトガル語、フランス語、ドイツ語は次のリリースで提供されます([CHANGELOG.md](CHANGELOG.md)の Unreleased を参照)。

短い紹介動画(英語、音声は合成)もあります。[Gitに置くチームWiki](https://youtu.be/tm1xB9x9HeY)、[MCP経由でAIエージェントがWikiを更新する様子](https://youtu.be/3ORtBgYlIeY)をご覧ください。

---

## エージェント向けの設計

FolioはチームのためのLLM Wikiです。エージェントがMarkdownページのWikiを保守するというパターンを、共有され、Gitに置かれ、アクセス権・履歴・MCPサーバーを備えた形で実現します。人が書いたものとエージェントが学んだものが同じページに集まり、チーム共有のセカンドブレインになります。詳しくは[人とAIエージェント](https://foliowiki.online/people-and-ai-agents/)をご覧ください。

[![evergreen-it-dev/folio MCP server](https://glama.ai/mcp/servers/evergreen-it-dev/folio/badges/score.svg)](https://glama.ai/mcp/servers/evergreen-it-dev/folio)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-evergreen-it-dev-folio-10654578/badge.svg)](https://www.tensorblock.co/mcp/servers/github-evergreen-it-dev-folio-10654578)


**MCPサーバー。** `/mcp` で59のツールを提供します。スペースの一覧と検索、ページの読み取り・書き込み・移動、フォームの作成、データテーブルの照会と更新、ホワイトボードやObsidianのベースの作成と編集、インタラクティブなアーティファクトの公開、履歴やコメントの読み書き、リンクグラフの取得などが可能です。接続には個人アクセストークンを使うか、ベンダーのクラウドで動くクライアント(claude.ai、Claude Desktop、ChatGPT)ではOAuth 2.1を使います。ChatGPTのディープリサーチ用に `search` と `fetch` も用意しています。

```bash
claude mcp add folio --transport http https://wiki.example.com/mcp \
  --header "Authorization: Bearer folio_pat_…"
```

**すぐ使える設定。** Claude Code(プラグインとスキル)、Cursor、VS Code、Codex、n8n、Open WebUI、ChatGPT、Claude向けの設定ファイルを[integrations/](integrations/)に置いています。プレースホルダー付きの設定、エージェント向けのルール、手順書が含まれます。Webサイトにもガイドがあります: [Folio with Claude](https://foliowiki.online/integrations/claude/?utm_source=github&utm_medium=readme&utm_campaign=repo-ja)、[Folio with Claude Code](https://foliowiki.online/integrations/claude-code/?utm_source=github&utm_medium=readme&utm_campaign=repo-ja)。

**エージェントの編集のレビュー。** スペースのメニューの **AI agents** から、スペース管理者は **Edit at once** を **Send edits for review** に切り替えられます。切り替えると、APIトークンによる `update_page`、`create_page`、`PUT /api/pages/:id` は提案として保存され、編集者または管理者がレビュー一覧で行ごとの差分を確認して承認するまでページは変わりません。対象はMarkdownページです。

**チームスキル。** タグ `skill` と `description` プロパティを付けたページは、`list_skills`、`get_skill`、MCPプロンプトを通じて、接続したすべてのエージェントに提供されます。チームの指示を各マシンのプロンプトファイルではなく、Wikiに置けます。詳細: [docs/TEAM-SKILLS.md](docs/TEAM-SKILLS.md)。

**エージェント向けのMarkdown。** 任意のページ(必要なら子ページも含む)を、整ったMarkdownを返す1本のリンクにできます。スクレイピングもHTMLもログインも不要です。

```bash
curl https://wiki.example.com/share/<token>.md
```

エクスポートはMarkdown、YAML、PDF、DOCX、スペース全体のzipに対応しています。

claude.aiやChatGPTでは、`https://wiki.example.com/mcp` をカスタムコネクタとして追加し、Folioにサインインして、同意画面で `read` または `read` + `write` を許可します。コネクタはあなたの権限で動作し、書き込みはあなたの名前でGitに保存されます。手順: [docs/MCP.md](docs/MCP.md#oauth-connect-from-claudeai--chatgpt)。

**安全な設計。** トークンやOAuthの許可が所有者の権限を超えることはなく、`read` トークンでは書き込めません。管理操作はどちらでも実行できません。詳細: [docs/MCP.md](docs/MCP.md)。

---

## Confluenceからの移行

ConfluenceのページまたはツリーをFolioに指定すると、ページをMarkdownとして取り込みます。画像、コード、チェックリストも変換され、パネルはコールアウトになります。Confluence Cloudとオンプレミス版のページに対応し、Confluence Cloudのホワイトボードは Excalidraw のボードになります。

まずテスト取り込みを行ってください。すべてのマクロに対応するものがあるわけではありません。[まだ対応していないこと](docs/LIMITATIONS.md)は、正直に書いてあります。

Markdownだけが必要な場合は、[Confluence to Markdown コンバーター](https://foliowiki.online/tools/confluence-to-markdown/?utm_source=github&utm_medium=readme&utm_campaign=repo-ja)をお使いください。比較記事: [Folio vs Confluence](https://foliowiki.online/compare/confluence/?utm_source=github&utm_medium=readme&utm_campaign=repo-ja)。

ObsidianのキャンバスとベースはFolioでページとして開けます。

---

## 起動方法

必要なのは [Docker](https://docs.docker.com/get-docker/) と [Git](https://git-scm.com/downloads) だけです。

| 場所 | 方法 |
|---|---|
| 手元のコンピューター | `docker compose up -d` |
| サーバーまたはVPS | 公開イメージから1コマンド: [`deploy/vps`](deploy/vps/)。または上記のcomposeファイルに `--profile https` を付けると自動でHTTPSになります |
| Coolify、Railway、Render、DigitalOcean、Dokploy、CapRover、Easypanel、Portainer、Fly.io、Unraid、Umbrel、CasaOS | [`deploy/`](deploy/) に用意されたキットを使います。[One-click and PaaS](docs/INSTALL.md#one-click-and-paas)を参照してください |
| その他のコンテナ基盤 | `Dockerfile` から、PostgreSQL、Redis、永続ボリュームとあわせて構築します。[要件](docs/INSTALL.md#other-platforms)を参照してください |
| Vercel、Netlifyなどのサーバーレス | 非対応です。FolioはGitリポジトリをディスクに保持し、ライブ接続を維持する常駐サーバーです |

ドメイン、HTTPS、アップデート、バックアップ: [docs/INSTALL.md](docs/INSTALL.md)。すべてのインストール方法: [foliowiki.online/install](https://foliowiki.online/install/?utm_source=github&utm_medium=readme&utm_campaign=repo-ja)。

**テレメトリーはありません。** 運用中のFolioが、利用状況をだれかに送信することはありません。分析ライブラリは読み込まれず、Folioの作者や第三者への接続も開きません。例外は、公開デモを運営する方向けのオプトインのみです(`FOLIO_POSTHOG_KEY`)。ご自身のSentryプロジェクトへのエラー報告(`SENTRY_DSN`)も任意で、設定しなければライブラリも接続もありません。詳細: [docs/INSTALL.md](docs/INSTALL.md#optional-analytics-hook-off-by-default)、[docs/INSTALL.md](docs/INSTALL.md#optional-error-reporting-off-by-default)。

---

## 制限事項

まだ対応していないことは [docs/LIMITATIONS.md](docs/LIMITATIONS.md) に正直に記載しています。導入前にご確認ください。

## ドキュメント

- [Webサイト: foliowiki.online](https://foliowiki.online)
- [公開デモ: demo.foliowiki.online](https://demo.foliowiki.online/?utm_source=github&utm_medium=readme&utm_campaign=repo-ja)(共有ログイン、24時間ごとにリセット)
- [インストール、HTTPS、アップデート、バックアップ](docs/INSTALL.md)
- [機能一覧](docs/FEATURES.md)
- [まだ対応していないこと](docs/LIMITATIONS.md)
- [エージェント向けのMCPとREST](docs/MCP.md)
- [チームスキル: エージェントへの指示をWikiのページとして管理](docs/TEAM-SKILLS.md)
- [SlackとMicrosoft Teamsでのリンクプレビュー](docs/CHAT-PREVIEWS.md)
- [変更履歴](CHANGELOG.md)

## 開発

```bash
cp .env.dev.example .env
docker compose -f docker-compose.dev.yml up -d   # PostgreSQL, Redis, MinIO
npm install
npm run dev                                      # http://localhost:4871
```

Node.js 22.12以降(アシスタントを使う場合は22.13以降)が必要です。参加方法は [CONTRIBUTING.md](CONTRIBUTING.md) をご覧ください。コントリビューターがエージェントの場合は [AGENTS.md](AGENTS.md) も参照してください。

## サポートとセキュリティ

質問やバグ報告は [SUPPORT.md](SUPPORT.md) をご覧ください。脆弱性は、[SECURITY.md](SECURITY.md) の手順に従って非公開で報告してください。

## ライセンス

[MIT](LICENSE)

---

*完全で最新のドキュメントは英語版([README.md](README.md))にあります。この日本語訳は更新が遅れる場合があります。*

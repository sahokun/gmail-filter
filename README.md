# Gmailフィルタ管理

iPhoneから大量のGmailフィルタを管理する、個人用のGASアプリです。スプレッドシートに下書きと履歴を保存し、変更を確認してからまとめてGmailへ反映します。

**管理版 `manager-4` を実装済み。** 検索・絞り込み、密度切り替え、条件と処理の編集、一括変更・削除、迷惑メールにしないアドレスの複数登録、専用アドレス帳の集約、外部変更検出、バックアップからの下書き復元、競合の比較・解決、中断からの再開に対応します。迷惑メールフォルダへの移動と既存メールへの適用は対象外です。

- **[既存の管理版からの更新手順](docs/manager-4-update.md)**
- **[導入・使い方・実環境の確認手順](docs/manager-setup.md)**
- [確定仕様](docs/specification.md) / [データ・反映・復旧の設計](docs/architecture.md)
- [検証結果と完成確認](docs/verification.md)
- [初期要件](docs/requirements.md) / [先行検証のユーザー報告](docs/probe-results.md)

Apps Scriptに配置するのは `app/` の7ファイルです。旧版の3ファイルだけを置き換える手順とは異なります。詳しくは導入手順を参照してください。`probe/` は先行接続検証用で、管理版と混在させません。

ローカル検証：

```sh
node --test tests/*.test.cjs
PLAYWRIGHT_MODULE=/path/to/playwright node tests/browser.cjs
```

ブラウザ検証には既存のPlaywrightとそのChromiumを利用します。ブラウザテストもGmailはモックで、実アカウントを変更しません。通常の単体テストには外部依存はありません。

171件の取り込み・スプレッドシート保存・iPhoneでの一覧検索はユーザー報告で成功しています。**管理版の実Gmailへの作成・削除とiPhoneの編集操作は未検証**です。実環境確認は上の手順でテスト用ルールから行います。

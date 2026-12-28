# カード利用通知の自動取り込み用 Google Apps Script

別の Google アカウントの Gmail から、カード2社の利用通知・返金通知だけを1日1回読み取り、収支管理アプリの受け取り口へ送るスクリプトです。

- 差出人・件名・送信先 URL・秘密鍵はすべて **スクリプトプロパティ** に設定します（コードには書きません）。
- Gmail の読み取りには **Gmail API（拡張サービス）** を使い、権限は `gmail.readonly`（閲覧のみ）、外部送信、毎日トリガーの3つだけに絞ります（`https://mail.google.com/` へ権限を広げません）。メールの変更・削除・既読化は行いません。
- 必須項目が空の場合や `INGEST_URL` が `https://` で始まらない場合は送信せずエラーで停止します。また、`followRedirects: false` により転送先へ秘密鍵を送らないようにしています。

## スクリプトプロパティに設定する項目

| プロパティ名 | 必須 | 内容 | 例（架空） |
|---|---|---|---|
| `INGEST_URL` | 送信時必須 | アプリの受け取り口 URL（`https://` 必須） | `https://example.run.app/api/ingest/card-notifications` |
| `INGEST_API_KEY` | 送信時必須 | アプリ側と同じ秘密鍵 | （発行したランダム文字列） |
| `CARD1_KEY` | 任意 | カード1の識別子（省略時は `card_1`） | `card_1` |
| `CARD1_FROM` | 必須 | カード1の差出人アドレス（複数時はカンマ区切り） | `notify@card1.example` |
| `CARD1_SUBJECT_REGULAR` | 必須 | カード1 通常利用の件名 | （実際の件名） |
| `CARD1_SUBJECT_ARRIVAL` | 必須 | カード1 売上到着分の件名 | （実際の件名） |
| `CARD1_EXCLUDE_SUBJECTS` | 任意 | カード1 除外キーワード（カンマ区切り） | `ご利用不可のお知らせ,お振替内容確定のご案内` |
| `CARD2_KEY` | 任意 | カード2の識別子（省略時は `card_2`） | `card_2` |
| `CARD2_FROM` | 必須 | カード2の差出人アドレス（複数時はカンマ区切り） | `notify@card2.example` |
| `CARD2_SUBJECT_PRELIM` | 必須 | カード2 速報版の件名 | （実際の件名） |
| `CARD2_SUBJECT_CONFIRMED` | 必須 | カード2 確報版の件名 | （実際の件名） |
| `CARD2_SUBJECT_REFUND` | 必須 | カード2 返金版の件名 | （実際の件名） |
| `CARD2_EXCLUDE_SUBJECTS` | 任意 | カード2 除外キーワード（カンマ区切り） | `明細更新,引落` |
| `CARD2_GENERIC_MERCHANTS` | 任意 | 店名として扱わない汎用表記（省略可） | `国内加盟店,海外加盟店` |
| `SUSPECT_SUBJECT_KEYWORDS` | 任意（推奨） | 件名変更を検知するための「利用通知らしい語」（カンマ区切り） | `ご利用,利用,払い戻し,払戻,返金` |
| `CARD1_SUSPECT_SUBJECT_KEYWORDS` | 任意 | カード1専用の利用通知らしい語（共通設定に追加） | （必要に応じて設定） |
| `CARD2_SUSPECT_SUBJECT_KEYWORDS` | 任意 | カード2専用の利用通知らしい語（共通設定に追加） | （必要に応じて設定） |

※ `testDryRun` は `INGEST_URL` と `INGEST_API_KEY` が空でも動作します（カード系の必須7項目は検証されます）。

## 導入手順

1. 通知メールが届く Google アカウントで [Google Apps Script](https://script.google.com/) を開き、新しいプロジェクトを作成する。
2. プロジェクトの設定（歯車アイコン）で「`appsscript.json` マニフェストファイルをエディタで表示する」をオンにする。
3. `appsscript.json` に [appsscript.json](./appsscript.json)、`Code.gs` に [Code.gs](./Code.gs) の内容を貼り付けて保存する（左メニュー「サービス」に `Gmail` が表示されます）。
4. 「プロジェクトの設定 → スクリプトプロパティ」に上の表の各値を登録する。
5. まず関数 `testDryRun` を実行し、承認画面で Gmail の権限が「メールの閲覧（読み取り専用）」だけになっていることを確認のうえ許可する。送信せずに読み取り件数だけがログに出ることを確認する（本文・店名・金額・鍵はログに出ません）。
6. 問題なければ `runDailyIngest` を1回手動実行する（初回は35日分を取り込みます）。
7. `installDailyTrigger` を1回実行すると、毎日午前7時台（日本時間）に14日分を自動取得するトリガーが登録されます。

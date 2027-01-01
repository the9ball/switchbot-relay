# SwitchBot read-only relay

SwitchBot OpenAPI v1.1 を読み取り専用で中継する Cloudflare Workers の PoC。
Muse からの Bearer 認証を検証した後に、Worker が SwitchBot 用の HMAC 署名を作る。
実際の API やデバイスを使わず、合成データのテストで検証する。MCP ではない。

## HTTP API

| Method / path | 認証 | 用途 |
| --- | --- | --- |
| GET /healthz | なし | 固定の `{"status":"ok"}`。設定状態や上流の疎通は示さない |
| GET /devices | Bearer | デバイス一覧 |
| GET /devices/{deviceId}/status | Bearer | デバイスの状態 |

デバイス ID は URL パーサが正規化したパスにおける未デコードの ASCII 英数字・
ハイフン・アンダースコアのみ、1–128 文字。クエリ・他のパスやメソッドは拒否する。
入力のヘッダーや本文は上流へ転送せず、上流 URL を固定の
`https://api.switch-bot.com/v1.1` から組み立てる。リダイレクト、再試行は行わない。
上流 fetch と JSON 本文の読み取りには 5 秒のタイムアウトを設ける。

HTTP 2xx の SwitchBot JSON 応答は HTTP status と `statusCode`、`body` のみを返す。
**HTTP 2xx かつ SwitchBot の `statusCode` が 100 の場合だけ API 成功** と判断する。
それ以外の API statusCode は呼出し側で失敗として扱う。
非 2xx、壊れた JSON、通信・署名エラーは固定の 502 応答
(`{"error":"upstream_error"}`) に変換する。設定不足は 503、不正な認証は 401、
不許可のメソッドは 405、URL は 400 または 404。応答には `Cache-Control: no-store` を
設定する。ログ出力、CORS の追加、デバイス操作用のエンドポイントはない。

認証済みの応答にはプライベートな機器情報が含まれるため、ログや公開資料に載せない。
Cloudflare のセキュリティイベント等にも URL パス上のデバイス ID が含まれ得るため、
閲覧権限を制限し、記録を外部へ共有しない。
[公式 API](https://github.com/OpenWonderLabs/SwitchBotAPI/blob/main/README.md#request-limit)
の日上限は 10,000 リクエスト。PoC は永続カウンタを持たず、低頻度の手動呼出しのみ。
無人ポーリングの前には別途、他の利用も考慮した上限対策が必要。

## 設定と将来の公開手順（今回未実施）

Worker の Secret 名は `SWITCHBOT_TOKEN`、`SWITCHBOT_SECRET`、
`MUSE_BEARER_TOKEN`。後者は SwitchBot の秘密とは異なる十分に強いトークンを使う。
値をリポジトリ、CI、チャット、ログ、公開資料に入れない。

現在の wrangler.toml は workers.dev と Preview URL、Logs・Traces を無効化し、
独自ドメインも指定していない。**このまま公開・デプロイしない。**
今後の公開は [cloudflare-infra](https://github.com/the9ball/cloudflare-infra)
の新規 Worker 手順を確認し、別途認可を得て次の順に実施する。

1. 独自ホスト名を決定し、DNS/他 Worker と競合がないことを確認する。
   WAF とレート制限の設定を先行 Apply する。
2. 独自ドメインの route を設定してデプロイする。Apply/Connect/push により
   自動デプロイされる対象ブランチにも、workers.dev/Preview 無効化と独自ドメインの
   設定が済んでいることを事前に確認する。
3. Cloudflare の Settings > Domains & Routes 画面で workers.dev と Preview URL の
   閉止を確認する。ログ・トレース設定も確認する。
4. ここまで確認した後にユーザーが Secret を設定する。
5. 別途認可された疎通確認を行う。

今回の対象外: 実 API、実デバイス、秘密取得・設定、デプロイ、DNS/WAF、
アカウント設定、課金。CI はテストのみ。

## テスト

Node.js 24 を使い、`npm test` を実行する。依存パッケージはない。
テストは必ず fetch を置き換え、外部通信を行わない。

参考: [SwitchBot OpenAPI v1.1](https://github.com/OpenWonderLabs/SwitchBotAPI/blob/main/README.md)、
[Workers Web Crypto](https://developers.cloudflare.com/workers/runtime-apis/web-crypto/)、
[Workers Node.js crypto](https://developers.cloudflare.com/workers/runtime-apis/nodejs/crypto/)、
[Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/)。

# bounty-hunter-watch

单文件赏金巡检脚本，零依赖，Node 18+。每 20 分钟扫一次 Frantic 官方看板和 GitHub 带金额的 bounty issue，有新条目就推 webhook。

## 用法

```bash
curl -fsSL https://raw.githubusercontent.com/hdf-cmd/bounty-hunter-watch/main/watch.mjs -o watch.mjs
GITHUB_TOKEN=ghp_xxx WATCH_WEBHOOK='https://qyapi.weixin.qq.com/...' node watch.mjs
```

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| GITHUB_TOKEN | 否 | 不填只扫 Frantic |
| WATCH_WEBHOOK | 否 | 不填只写日志 |
| WATCH_WEBHOOK_KIND | 否 | wecom/dingtalk/feishu/serverchan/telegram/json，按 URL 自动识别 |
| WATCH_TG_CHAT | Telegram 时必填 | chat_id |
| MIN_GITHUB | 否 | 默认 100（美元） |
| MIN_FRANTIC | 否 | 默认 1 |
| STATE_FILE | 否 | 默认 ./watch-seen.json |

## 定时

```bash
*/20 * * * * cd /opt/bounty-watch && GITHUB_TOKEN=... WATCH_WEBHOOK=... /usr/bin/node watch.mjs --quiet >> watch.cron.log 2>&1
```

`watch-seen.json` 是去重账本，别删。

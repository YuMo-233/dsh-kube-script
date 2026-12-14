# HTTP 面板接口

本插件**不注册任何工具**。要用 HTTP 驱动它，路由只绑 `127.0.0.1`，并显式注册为**匿名路由**（DSH 0.2.2-rc.2 起插件路由默认要鉴权，漏了这个声明会被挡成 `401 unauthorized`）。

## 端口

**不要硬编码端口。** 从当前 DSH 会话 / GUI URL / 环境变量里取。这个端口每次启动都可能变。

## GET /dsh-kube-script/panel

返回完整状态快照：

```json
{
  "ok": true,
  "root": "C:\\Users\\<你>\\.dsh\\dsh-kube-script",
  "profile": "desktop",
  "debug": false,
  "state": {
    "packages": [
      {
        "name": "my-fix",
        "dir": "...",
        "plane": "server",
        "target": "some-plugin",
        "targetVersion": "1.2.3",
        "status": "ok",
        "reasons": [],
        "scripts": [{ "file": "fix.js", "name": "fix" }]
      }
    ],
    "hooks": ["agent/pre-step"],
    "bridges": ["agent/pre-step"],
    "servicePatches": [{ "name": "tools", "scripts": ["my-fix"] }],
    "fetchRules": [],
    "failed": [],
    "loadedScripts": []
  },
  "clientScripts": [],
  "ledger": []
}
```

### status 取值与含义

| status | 含义 | 下一步 |
|---|---|---|
| `ok` | 已加载 | 行为没变就看是不是需要刷新页面 / 换了文件名 |
| `mismatch` | 目标插件没装或版本不在 `targetRange` | 看 `reasons` 里的实际版本 |
| `invalid` | `manifest.json` 有问题（大概率 BOM / 非法 JSON） | 重写成无 BOM UTF-8 |
| `failed` | `activate` 抛了 | `reasons` 里是堆栈；CJS 记号会明确标出 |
| `disabled` | manifest 里 `disabled: true` | 面板开关或改 manifest |

**写任何脚本之前先 GET 一次**。`root` 告诉你脚本该放哪儿，`state.packages` 告诉你目标插件装了没、装的是哪个版本。

## POST /dsh-kube-script/panel

三个 action：

```json
{ "action": "reload" }
{ "action": "setEnabled", "name": "my-fix", "enabled": false }
{ "action": "setDebug", "value": true }
```

| action | 效果 |
|---|---|
| `reload` | `unloadAll()` 后重扫重载全部脚本包，返回 `{ ok, summary, state }` |
| `setEnabled` | 把 `disabled` 写回该包的 `manifest.json`，然后重载 |
| `setDebug` | 切 `api.log.debug` 输出 |

`reload` 是幂等的：`unloadAll()` 会摘掉钩子、还原服务补丁、还原 fetch 规则、清理账本孤儿条目，然后重新来一遍。

## 用 curl 驱动

```bash
PORT=<从会话 URL 里取>
curl -s "http://127.0.0.1:$PORT/dsh-kube-script/panel"
curl -s -X POST "http://127.0.0.1:$PORT/dsh-kube-script/panel" \
     -H 'content-type: application/json' -d '{"action":"reload"}'
```

Windows PowerShell 的 `curl` 是 `Invoke-WebRequest` 的别名，引号转义很麻烦，用 `curl.exe` 显式调用真 curl。

`401 unauthorized` 说明插件还是 0.2.0 及更早：它没有声明匿名路由，在 DSH ≥ 0.2.2-rc.2 上被宿主的新默认策略拦了。升级到 0.2.1 即可。

## 排查用的一行命令

把状态压成可读的一行，快速定位是哪个包在报错：

```bash
curl -s "http://127.0.0.1:$PORT/dsh-kube-script/panel" | \
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);for(const p of j.state.packages)console.log(p.name,'['+p.status+']',p.reasons.join('; '))})"
```

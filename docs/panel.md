# 管理面板与配置账本

## 管理面板

client 平面在左侧边栏注册「脚本」入口（排在「插件」按钮旁），点击后在主面板区打开管理页：

- 全部脚本包：状态徽章（`ok` / `disabled` / `mismatch` / `invalid` / `empty`）、目标插件与版本约束、作者、包内脚本路径
- 每包一个开关，直接写回它的 `manifest.json`
- client 脚本执行状态
- 配置覆写账本
- 「热重载」「调试」两个开关

没有 client 平面的 profile（比如 ACP、headless）不会出现侧边栏入口，但脚本照常加载；此时用下面的 HTTP 接口操作。

## HTTP 接口

路由只绑 `127.0.0.1`，本机直连即可；插件显式把它注册为**匿名路由**（DSH 0.2.2-rc.2 起插件路由默认要鉴权，漏了这个声明会被挡成 `401 unauthorized`）。

`GET /dsh-kube-script/panel` 返回：

```json
{ "ok": true, "root": "...", "profile": "desktop", "debug": false,
  "state": { "packages": [ ... ] }, "clientScripts": [ ... ], "ledger": [ ... ] }
```

`POST /dsh-kube-script/panel`：

| action | 参数 | 作用 |
|---|---|---|
| `reload` | — | 热重载全部脚本包 |
| `setEnabled` | `name`, `enabled` | 启停单个包，写回它的 `manifest.json` |
| `setDebug` | `value` | 切调试日志 |

> 宿主 webServer 的 POST body 读不可靠，关键参数建议走 query。详见 [pitfalls.md](pitfalls.md#9-宿主-webserver-的-post-body-读不可靠状态走-query-兜底)。

## 配置覆写账本

`api.config.override` 不直接改内存配置，而是把覆写写进 profile 的 `cordis.patch.yml` 托管区块：

```yaml
# --- dsh-kube-script managed BEGIN ---
# script: snowluma-humanize/humanize.js
- id: qq-bridge
  config:
    reply:
      humanize: true
# --- dsh-kube-script managed END ---
```

每个条目带 `# script:` 归属注释；脚本删除或失配时**精确摘除自己的条目**，手工写的其他配置不受影响。

同一插件实例（同 `- id:`）**分多次写不同路径是累加而非覆盖**：账本按 (包 id + 配置路径) 深合并，写第二次不会抹掉第一次的键。

托管区块的标记行**必须**以 `#` 开头，写成裸 `--- ... managed BEGIN ---` 会让 DSH 起不来——详见 [pitfalls.md](pitfalls.md) 第 5 条。

## 故障隔离与热重载

- 脚本抛异常只禁用脚本自己 + notify 报警，**绝不拖垮 DSH 启动**
- 运行期钩子异常只记日志
- `dsh-kube-script.debug` 配置（或面板开关）打开后输出 `api.log.debug` 调试日志

| 修改内容 | 生效方式 |
|---|---|
| 事件钩子 / 配置覆写 / fetch 拦截 / 服务补丁 | 面板 reload 即时生效（无需重启） |
| client 槽位 / client 脚本 | 刷新页面 |
| 技能正文（`skill/` 目录） | 立刻生效（正文按需读盘） |

## manifest.json 全字段

```json
{
  "target": "qq-bridge",
  "targetRange": ">=1.0.0 <2.0.0",
  "description": "让 snowluma 的回复更有人味",
  "author": "YuMo233",
  "disabled": false
}
```

- `target`（必填）：目标插件包名
- `targetRange`（可选）：semver 范围，支持 `^ ~ >= > < <= =` 及空格 AND 组合
- `author`（可选）：**作者署名，写真正作者的名字**——dsh-kube-script 是工具不是作者，也不是来源插件名；沿用别人的脚本保留原作者。面板包卡片右上角以灰标签显示
- 包内 `.js` 自动扫描发现
- 失配以包为单位：目标未安装或版本不满足 → **整包禁用 + 日志 + notify 报警**
- 包内可放可选的 `profiles` 白名单，限制脚本只作用于特定 profile

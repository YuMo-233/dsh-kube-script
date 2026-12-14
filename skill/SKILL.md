---
name: dsh-kube-script
description: >
  用独立脚本包修补或定制已安装的 DSH 插件的行为（不改插件源码、不等上游发版）。
  当某个 DSH 插件行为不符预期、你打算直接改它的 node_modules 或源码时，先看这个。
  也用于：写一个能热重载的 DSH 修改脚本、排查脚本包为什么没生效或被隔离。
  中文触发：改插件行为、写个脚本改 DSH、给 XX 插件打补丁、脚本面板、脚本包没生效。
  注意：这是一个 DSH 插件脚本系统，和 Minecraft / KubeJS 模组没有任何关系。
---

# dsh-kube-script

## 这是什么

一个 DSH 插件（包名 `dsh-kube-script`），作用是**加载别人写的修改脚本**。它自己什么都不改，只是提供一层：

- 脚本集中放在 `~/.dsh/dsh-kube-script/`，与插件代码完全隔离 —— 插件更新/重装都不会丢修改；
- 每个脚本包用 `manifest.json` 声明「我改的是哪个插件」，目标没装或版本失配就**整包禁用并报警**；
- 脚本抛异常只禁用脚本自己，不会拖垮 DSH 启动。

名字里的 kube-script 只是向 Minecraft 的 KubeJS 致敬的写法。**它不是 KubeJS，不是 Minecraft 模组，不是 Minecraft 服务端插件**，看到这个名字不要往 Minecraft 方向联想。

## 什么时候用它

用户想做的修改属于「钩一下 / 覆一下 / 打一下补丁」时用它：

| 用户想做的事 | 对应原语 |
|---|---|
| 改某个插件处理事件时的决策（加延迟、改路由、拦一次工具调用） | `api.on(event, handler)` |
| 改某个插件的配置项（持久化，可精确回滚） | `api.config.override(path, value)` |
| 给某个插件的服务换个行为（套一层日志、改个返回值） | `api.service.patch(name, mutator)` |
| 拦/改某个 HTTP 请求（换超时策略、加头） | `api.fetch.wrap(matcher, handler)` |
| 往 DSH 界面塞一块 UI | `api.slot(...)`（仅 client 平面） |

**不该用它的时候**：用户要的是「新工具 / 新服务 / 新路由 / 新依赖 / 可分发的东西」—— 那是写一个独立 DSH 插件，不是写脚本。脚本是叶子，不是构建块。

## 三十秒上手

```bash
# 脚本根目录（插件启动时会自动创建）
~/.dsh/dsh-kube-script/
├── server_scripts/      # Node 侧，ESM，export function activate(api)
└── client_scripts/      # 浏览器侧，纯脚本体，用 require 取页面已打包的模块
```

一个最小脚本包：

```
~/.dsh/dsh-kube-script/server_scripts/my-fix/
├── manifest.json   { "target": "some-plugin", "author": "你的名字" }
└── fix.js          export function activate(api) { ... }
```

写完调 `POST /dsh-kube-script/panel` `{"action":"reload"}` 即生效，不用重启 DSH。

## 没有工具时怎么用它

本插件**不注册任何工具**（这是刻意的设计决定），这份说明书就是随插件一起分发的（`skill/` 目录，插件启动时挂到技能目录）。要驱动它，直接走 HTTP，路由只绑 `127.0.0.1`，并显式注册为**匿名路由**（DSH 0.2.2-rc.2 起插件路由默认要鉴权，漏了这个声明会被挡成 `401 unauthorized`）：

```bash
curl -s http://127.0.0.1:<DSH 端口>/dsh-kube-script/panel
curl -s -X POST http://127.0.0.1:<DSH 端口>/dsh-kube-script/panel \
     -H 'content-type: application/json' -d '{"action":"reload"}'
```

GET 返回 `{ ok, root, profile, debug, state, clientScripts, ledger }`，`state.packages` 里是每个脚本包的状态与失配原因 —— **写脚本前先 GET 一次**，别猜。

端口别硬编码：从环境或当前会话 URL 里取。详见 `references/panel-api.md`。

## 四个原语（速查）

```js
export function activate(api) {
	// ① 事件钩子：返回 undefined = 完全透传；要改就先 await next() 再 spread
	api.on('agent/pre-step', async (payload, next) => ({ ...(await next()), delayHint: 800 }));

	// ② 配置覆写：写进 profile 的 cordis.patch.yml 托管区块，可逐条摘除
	api.config.override('some-plugin.someKey', true);

	// ③ 服务打补丁：拿到活实例原地改，返回 cleanup 用于还原
	api.service.patch('tools', (tools) => {
		const original = tools.get;
		tools.get = (name) => original(name);
		return () => { tools.get = original; };
	});

	// ④ fetch 拦截：洋葱式，返回 undefined 由框架代发，返回 Response 则你已代发
	api.fetch.wrap({ urlIncludes: '/v1/chat/completions' }, async (request, next, helpers) => {
		request.init.signal = helpers.createIdleSignal({ firstByteMs: 60_000 }).signal;
		return next();
	});
}
```

每条原语的完整契约、参数形态、返回值和幂等语义见 `references/primitives.md`。

## 写之前必读的坑

下面每一条都是真实故障换来的，不是理论风险：

1. **服务端脚本必须是 ESM** —— 写 `require(...)` / `module.exports` 语法完全合法，`node --check` 全绿，但跑起来就是 `require is not defined in ES module scope`，表现为「脚本静默不生效」。写客户端脚本反过来，**不能 import/export**。
2. **写 `cordis.patch.yml` 绝不能有裸 `---`** —— 那是 YAML 文档分隔符，会让整个文件解析失败、DSH 起不来。托管区块的标记行必须以 `#` 开头。
3. **写 `manifest.json` 不能带 BOM** —— PowerShell 的 `Set-Content` 默认加 BOM，然后包状态永远是 `invalid`。
4. **钩子别自造决策对象** —— 不拥有决策就 `return undefined`；要改必须先 `await next()` 再 spread，否则会顶掉宿主的 `kind`/`messages`。
5. **绝不手工 `ctx.emit` 别人的水面事件** —— listener 会无条件调 `next()`，`next is not a function` 会冒泡成 host 的 fatal load failure，直接把 DSH 干掉。
6. **client 槽位注册要逐点兜住自己** —— cordis 的 `ctx.inject(inject, cb)` 不是槽位等待器，cb 里抛错会回滚整个 fiber，把 cb 里早先挂好的界面一起撤掉。

完整清单（含症状 / 原因 / 正确做法）见 `references/pitfalls.md`。

## 参考文件

| 文件 | 什么时候看 |
|---|---|
| `references/script-packages.md` | 建脚本包、写 manifest.json、搞清 target/targetRange/profiles 白名单 |
| `references/primitives.md` | 写具体脚本时查原语的完整契约与示例 |
| `references/pitfalls.md` | 脚本没生效 / 包状态异常 / DSH 起不来时先读这个 |
| `references/panel-api.md` | 没有工具、要走 HTTP 驱动插件时 |

## 排查顺序

脚本「没生效」时，按这个顺序查，别跳步：

1. `GET /dsh-kube-script/panel` → 看 `state.packages` 里这个包的 `status` 和 `reasons`；
2. `status: mismatch` → 目标插件没装或版本不在 `targetRange` 内（`reasons` 里有实际版本）；
3. `status: invalid` → `manifest.json` 有问题（大概率 BOM，或不是合法 JSON）；
4. `status: failed` → 脚本 `activate` 抛了，`reasons` 里是堆栈；用到了 CJS 记号会明确标出；
5. 状态 `ok` 但行为没变 → 改的内容属于「需要刷新页面」（client 槽位/client 脚本）或「换了文件名」；
6. 以上都对 → 打开 debug（`{"action":"setDebug","value":true}`）看 `api.log.debug` 输出。

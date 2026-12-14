# 已知坑与硬约束

每一条都是真实故障换来的。写脚本或排查「为什么不生效」时先读这一遍。

排查入口：`GET /dsh-kube-script/panel`，看 `state.packages[].status` 和 `reasons`。

---

## 1. 服务端脚本必须是 ESM（静默失效的最常见原因）

**症状**：包状态 `ok`，reload 报成功，但 `activate` 永远不执行。

**原因**：脚本包按 ESM 动态 `import` 加载。写成 CJS 的 `require(...)` / `module.exports` / `__dirname`，语法完全合法、`node --check` 全绿，只有真跑到那一步才抛 `require is not defined in ES module scope`。

**护栏**：扫描阶段就预检这几个记号，命中就写进包 `reasons`（`xxx.js 用了 CommonJS 记号（require(...)），脚本包按 ES module 加载`），并把包标成 `invalid` 而不是含糊的 `ok`；加载时再兜一道，直接隔离并给出同样的说明。

**正确写法**：

```js
import { readFileSync } from 'node:fs';
export function activate(api) { /* ... */ }
```

## 2. client 脚本不能 import/export

client 平面由 `new Function` 执行，不是模块。只能用 `require()` 取页面**已经打包**的模块（`react`、`@deepseek-ai/dsh-client-ui-primitives` 等），不能引入新依赖。写了 `import` 会在落盘校验阶段就被拒。

## 3. 脚本之间禁止互相 import

脚本是叶子不是构建块——共享代码请写在同一个脚本里，或「毕业」成独立插件。

## 4. manifest.json 不能带 BOM

**症状**：包状态 `invalid`，日志 `manifest.json 解析失败: Unexpected token`，但文件肉眼看完全正常。

**原因**：用 `Set-Content`（PowerShell 默认）写文件会加 UTF-8 BOM（`ef bb bf`），`JSON.parse` 认不了首字节。

**正确做法**：写 manifest.json 用无 BOM 的 UTF-8；PowerShell 手工写用 `-Encoding utf8NoBOM`。

## 5. 绝不能往 cordis.patch.yml 写裸 `---`（已有硬护栏）

**症状**：DSH Desktop 起不来，报 `YAMLException: end of the stream or a document separator is expected`。

**原因**：YAML 里 `---` 是文档分隔符。托管区块的标记行如果写成裸 `--- dsh-kube-script managed BEGIN ---`，会把整个 patch.yml 劈成三个文档，解析直接失败。这个坑的真实来历只是「当初觉得 `--- xxx ---` 看起来像条醒目分隔线」——它没有任何功能必要性。

**正确写法**：标记行必须是注释，以 `#` 开头：

```yaml
# --- dsh-kube-script managed BEGIN ---
# script: my-script
- id: some-plugin
  config:
    key: value
# --- dsh-kube-script managed END ---
```

**护栏**：写入统一走 `markerLine()`（自动加 `# `），定位走 `findMarkerLine()`（裸行和注释行都认，所以历史遗留的坏文件下次写入会自动痊愈）。此外 `writeScriptOverrides()` 在写盘前会用 `findBareYamlSeparator()` 扫全文，**命中裸分隔符就抛错、一个字节都不写**。所以本插件不可能再写出一个会让 DSH 起不来的 patch.yml。

## 6. 事件钩子别自造决策对象

不拥有决策就 `return undefined`（透传）；要改就先 `await next()` 拿宿主内建决策再 spread 它。直接返回自造对象会顶掉宿主的 `kind`/`messages` 等字段。

## 7. 绝不要手工 `ctx.emit` 别人的水面事件（会崩 DSH）

**症状**：DSH 整个挂掉，Host 子进程 `exitCode: 1`，日志末尾 `dsh-plugin-desktop: fatal load failure: TypeError: next is not a function`。

**原因**：水面（waterfall）事件的监听器签名是 `(payload, next)`，别人实现的监听器会**无条件调用 `next()`**。脚本里图省事写 `await ctx.emit('agent/request', { agent })` 只传了 payload、没传 `next`，任何第三方 listener 一执行就抛 `TypeError`，冒泡成 host 的 fatal load failure，Host 进程被直接 kill。

**正确做法**：不要自己 emit 事件。要观察就用 `api.on(事件, () => { ...; return undefined })`（插件的 bridge 会负责造 `next`）；要自测就别走事件，直接调用自己的内部函数。

## 8. 槽位注册：先普通 register，撞「未声明」再退回 slots.inject

**症状**：侧边栏「脚本」图标时而出现、时而消失，插件日志里没有任何错误。

**原因**：cordis 的 `ctx.inject(inject, cb)` **不是槽位等待器**，它起一个以服务为门闩的子 fiber；`cb` 里抛错会把整个 fiber 回滚，连 `cb` 里早先建好的 effect 一起拆掉。旧写法把侧边栏与主面板两处注册塞在同一个回调里，于是「`main` 槽位未声明」这一个异常顺手把已经挂好的侧边栏图标也撤了。

**正确做法**：每个界面点自己兜住自己（`mountSlot()`）——先普通 `ctx.slots.register()`，撞上 `slot "x" is not declared` 才退回 `ctx.slots.inject(x, ...)` 等声明落地。挂不上只缺一个界面，不影响其余界面和 client 脚本。`test/client-slots.test.mjs` 是这个行为的回归测试。

## 9. 面板 POST 直接读请求体：DSH 0.2.2-rc.2 起不再预读

**症状**：旧文档曾记录「`POST` 带 JSON body 恒被拒（如 `{"success":false,"error":"enabled must be boolean"}`），同样的值放进 URL query 才成功」。那是 **DSH 0.2.2-rc.2 之前**宿主派发链路抢在 handler 前面消费掉 body 造成的。

**现状（已核实）**：0.2.2-rc.2 起派发链路不再预读请求体——`webserver` 的 `handle()` 鉴权通过后直接 `responder.handler(req, res, peer)`，`gzip` 中间件只作用于响应，`webserver/request` 瀑布链上的处理器（二维码登录、连接状态监听）都不消费请求体。handler 自己 `req.on('data'/'end')` 读流即可，`test/index-apply.test.mjs` 的 POST 用例是这条的回归点。

**正确做法**：面板 POST 只走一个通道——`readJsonBody(req)` 把块 `push` 进数组后 `Buffer.concat(chunks).toString('utf8')`（逐块字符串拼接不可靠）。不要在代码里再造 query 兜底通道，本插件从来没实现过，凭空加一个只是多一条要维护的路径。

## 10. 改内容、新增或删除脚本包：reload 即可

ESM 按 URL 缓存，reload 会击穿缓存所以**改内容即时生效**；新增/删除脚本包同样只需 reload——`loadAll` 每次都重扫脚本目录，**不需要重启 DSH**。

## 11. 改脚本文件名、或动 client 侧：要重启 / 刷新

- **改了脚本的文件名**：同一份代码换了文件名，宿主里会残留下旧 entry 的事件绑定，必须重启 DSH。
- **client 槽位、client 脚本**：reload 不会重跑，**必须刷新页面**。
- **插件自身的源码（`node_modules` 里的包目录）**：HMR 默认忽略 `**/node_modules`（`dsh-hmr` 的 `Config.ignored`），改 `index.js` 这类文件**不会被热重载，必须重启 DSH**。reload 只管脚本包（`server_scripts` / `client_scripts` 目录），那是插件自己扫描加载的，与宿主对插件本体的 HMR 是两回事。

## 12. client 包的注册 id 必须是**裸包名**

**症状**：插件 client 侧完全不显示——侧边栏「脚本」入口没有，面板页面也不出现，控制台（或客户端日志）里报：

```
client-modules: could not load "dsh-kube-script": plugins/??dsh-kube-script/client.js&rev=...: loaded without registering "dsh-kube-script" via __ModuleLoader__.load
```

**根因（已核实源码）**：`dsh-client-modules` 的 `register()` 把 `registration.id` **原样**当键存进工厂表（`system.ts` 的 `const ownerId = registration.id` → `this.factories.set(id, ...)`），不做 `/client` 后缀归一；而脚本加载完成后 `arriveScript()` 用的是 **boot 图行 id**（就是裸包名 `dsh-kube-script`）去查 `this.factories.has(id)`。
两边对不上 → 判定「未注册」→ 脚本页不显示。官方所有包的 client 入口注册的都是裸包名；`<包名>/client` 只是 **require 时的 specifier**，不是注册 id。

**正确做法**：`window.__ModuleLoader__.load({ id: '<包名>', ... })` 的 id 写裸包名，不要带 `/client`。`test/client-slots.test.mjs` 的第 0 条断言（注册 id 等于裸包名、且不得以 `/client` 结尾）是这条的回归点。


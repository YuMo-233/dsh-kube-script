# 已知坑与硬约束

每一条都是真实故障换来的。写脚本或排查「为什么不生效」时先读这一遍。

排查入口：`GET /dsh-kube-script/panel`，看 `state.packages[].status` 和 `reasons`。

---

## 1. 服务端脚本必须是 ESM（静默失效的最常见原因）

**症状**：包状态 `ok`，reload 报成功，但 `activate` 永远不执行。

**原因**：脚本包按 ESM 动态 `import` 加载。写成 CJS 的 `require(...)` / `module.exports` / `__dirname`，语法完全合法、`node --check` 全绿，只有真跑到那一步才抛 `require is not defined in ES module scope`。

**现在的护栏**：扫描阶段就会预检这几个记号，命中就写进包 `reasons`（`xxx.js 用了 CommonJS 记号（require(...)），脚本包按 ES module 加载`）；加载时再兜一道，直接隔离并给出同样的说明。

**正确写法**：`import { readFileSync } from 'node:fs'` + `export function activate(api) { ... }`。

---

## 2. client 脚本不能 import/export

**症状**：落盘校验阶段直接被拒。

**原因**：client 平面由 `new Function` 执行，不是模块。

**正确做法**：用 `require()` 取页面**已经打包**的模块，不能引入新依赖。

---

## 3. 绝不能往 cordis.patch.yml 写裸 `---`（已有硬护栏）

**症状**：DSH Desktop 起不来，`YAMLException: end of the stream or a document separator is expected`。

**原因**：YAML 里 `---` 是文档分隔符。托管区块标记行写成裸 `--- dsh-kube-script managed BEGIN ---`，会把整个 patch.yml 劈成三个文档，解析直接失败。

**正确写法**：标记行必须是注释，以 `#` 开头。

**护栏**：写入统一走 `markerLine()`（自动加 `# `），定位走 `findMarkerLine()`（裸行和注释行都认，历史坏文件下次写入自动痊愈）。写盘前还会用 `findBareYamlSeparator()` 扫全文，命中裸分隔符就抛错、一个字节都不写。

---

## 4. manifest.json 不能带 BOM

**症状**：包状态 `invalid`，日志 `manifest.json 解析失败: Unexpected token`，但文件肉眼看完全正常。

**原因**：`Set-Content`（PowerShell 默认）写文件会加 UTF-8 BOM（`ef bb bf`），`JSON.parse` 认不了首字节。

**正确做法**：`-Encoding utf8NoBOM`，或直接用写入工具。

---

## 5. 事件钩子别自造决策对象

不拥有决策就 `return undefined`；要改就先 `await next()` 拿宿主内建决策再 spread。直接返回自造对象会顶掉宿主的 `kind`/`messages` 等字段。

---

## 6. 绝不要手工 ctx.emit 别人的水面事件（会崩 DSH）

**症状**：DSH 整个挂掉，Host 子进程 `exitCode: 1`，日志末尾 `dsh-plugin-desktop: fatal load failure: TypeError: next is not a function`。

**原因**：水面（waterfall）事件的监听器签名是 `(payload, next)`，别人实现的监听器会**无条件调用 `next()`**。脚本里写 `await ctx.emit('agent/request', { agent })` 只传 payload、没传 `next`，任何第三方 listener 一执行就抛 `TypeError`，冒泡成 host 的 fatal load failure，Host 进程被直接 kill。

**正确做法**：不要自己 emit。要观察就用 `api.on(事件, () => { ...; return undefined })`（插件的 bridge 负责造 `next`）；要自测就直接调用自己的内部函数。

---

## 7. 槽位注册要逐点兜住自己

**症状**：侧边栏入口时而出现、时而消失，日志里没有任何错误。

**原因**：cordis 的 `ctx.inject(inject, cb)` **不是槽位等待器**，它是起一个以服务为门闩的**子 fiber**；`cb` 里抛错会把整个 fiber 回滚，连 `cb` 里早先建好的 effect 一起拆掉。把两处槽位注册塞进同一个回调，于是「`main` 槽位未声明」这一个异常顺手把已挂好的侧边栏也撤了。

而槽位本身（`sidebar.panellist`、`main`）是各自插件在**自己的 apply() 里**声明的，本插件 `immediately: true` 会抢先激活，时机差真实存在。

**正确做法**：每个界面点自己 try/catch —— 先普通 `ctx.slots.register()`，撞上 `slot "x" is not declared` 才退回 `ctx.slots.inject(x, ...)` 等声明落地。挂不上只缺一个界面，不影响其余界面。

---

## 8. 宿主 webServer 的 POST body 读不可靠，状态走 query 兜底

**症状**：`POST` 带 JSON body 恒被拒，但同样的值放进 URL query 就成功。

**原因**：宿主 webServer 的 `req` 在这条链路上拿不到可靠的 body（实测连宿主自己的面板路由用 `curl -d` 都会 `JSON body 解析失败`），不是脚本自身 bug。

**正确做法**：状态类接口同时支持 query 与 body 两个通道，关键参数走 query。写 `readJsonBody` 用 `chunks.push(chunk)` + `Buffer.concat(chunks).toString('utf8')`，逐块字符串拼接不可靠。

---

## 9. 改脚本 reload 即可，但改了文件名要重启

ESM 按 URL 缓存，reload 会击穿缓存所以**改内容即时生效**；新增/删除脚本包同样只需 reload（`loadAll` 每次都重扫目录）。

**真正需要重启的是改了脚本的文件名**：同一份代码换了文件名，宿主里会残留下旧 entry 的事件绑定。

---

## 10. client 侧改动要刷新页面

client 槽位、client 脚本改动后 reload 不会重跑，**必须刷新页面**。

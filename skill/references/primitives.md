# 四个原语

脚本通过 `activate(api)` 拿到四个原语，全部作用于**已经存在的东西**。另有 client 平面的 `api.slot`。

---

## ① api.on(event, handler) — 事件钩子

真实挂在宿主 cordis 事件上，不是本地模拟。返回注销函数。

```js
export function activate(api) {
	// 只看不动：返回 undefined 就是完全透传，绝不干扰 DSH
	api.on('agent/pre-step', (payload) => {
		api.log.debug('当前步:', payload.step);
	});

	// 改决策：一定要先 await next() 拿到宿主的内建决策，再 spread 它
	api.on('agent/pre-step', async (payload, next) => {
		const decision = await next();          // { kind: 'enter', messages: [...] }
		return { ...decision, delayHint: 800 };
	});

	// 拦截：不调 next()，直接返回自己的决策（宿主内建逻辑不再执行）
	api.on('tools/pre-execute', (exec) => exec.name === 'some_write_tool'
		? { kind: 'cancel', reason: '本会话禁止脚本自我改写' }
		: undefined);
}
```

**waterfall 语义**：

| handler 返回 | 效果 |
|---|---|
| `undefined` | 完全透传，等价于没挂这个钩子 |
| 其它值 | 替换这一步的决策对象，**必须 spread 宿主决策**否则会丢字段 |
| `async (payload, next)` | 先 `await next()` 拿内建决策再改写（推荐形态：不会顶掉 `kind`/`messages`） |
| 不调 `next()` 直接返回对象 | 拦截，宿主内建逻辑不再执行 |

三条纪律：

1. 不拥有决策就 `return undefined`，别自造对象。
2. 想改就先 `await next()`，再 spread 它的返回值。
3. 钩子是异步的，慢 handler 会拖慢事件（这本身就是节奏控制能力）。

---

## ② api.config.override(path, value) — 配置覆写

不直接改内存配置，而是把覆写写进当前激活 profile 的 `cordis.patch.yml` 托管区块，**带账本，可精确摘除**。

```js
api.config.override('ui-chat.transcriptView', 'detailed');
api.config.override('some-plugin.reply.humanize', true);
```

写入效果：

```yaml
# --- dsh-kube-script managed BEGIN ---
# script: my-fix/fix.js
- id: ui-chat
  config:
    transcriptView: detailed
# --- dsh-kube-script managed END ---
```

- 每个条目带 `# script:` 归属注释，脚本删除或失配时**只摘除自己的条目**；
- 同一插件实例（同 `- id:`）分多次写不同路径是**累加而非覆盖**：账本按 (包 id + 配置路径) 深合并；
- 值必须可 JSON 序列化。

---

## ③ api.service.patch(name, mutator) — 服务打补丁

拿到**活的**服务实例，原地改它。返回注销函数。

```js
export function activate(api) {
	api.service.patch('tools', (tools, ctx) => {
		const original = tools.get;
		tools.get = (name) => {
			api.log.debug('取工具:', name);
			return original(name);
		};
		// 返回 cleanup：隔离 / 卸载时调用，把这一层抹掉
		return () => { tools.get = original; };
	});
}
```

**mutator 签名**：`(live, ctx) => void | (() => void)`

**为什么叫 patch 不叫 wrap**：cordis 服务是只读属性，包不成新对象塞回去 —— 能做的只有拿到活实例改它。

语义，全部经测试覆盖：

| 行为 | 说明 |
|---|---|
| 幂等 | 同一脚本对同一服务重复打补丁**不会叠第二层**，重载安全 |
| 叠加 | 多个脚本打同一服务时按**应用顺序**叠加 |
| 摘除中间层 | 先把上面几层还原、摘掉目标层、再按原顺序**重打一遍** |
| 服务迟到 | 服务尚未提供时自动等它到位再打，不用脚本自己轮询 |
| 失败隔离 | mutator 抛错 = 隔离该脚本 + 报警，不影响其他脚本 |
| 实例更换 | 服务提供者重载导致活实例变了，旧补丁整体作废重来 |

因为摘除时要「重打上面几层」，**mutator 必须写成「根据当前实例算出该变成什么样」的可重跑逻辑，cleanup 必须能只抹掉自己那一层**。写成「在原值上加一」这种不可重跑的，摘除中间层时数值会漂。

---

## ④ api.fetch.wrap(matcher, handler) — 全局 fetch 拦截

洋葱式拦截，运行时即时生效，无需重启。仅 server 平面。

```js
export function activate(api) {
	api.fetch.wrap({ urlIncludes: '/v1/chat/completions' }, async (request, next, helpers) => {
		// 把「整条请求一刀切超时」换成「没字节流动才超时」的看门狗
		const idle = helpers.createIdleSignal({ firstByteMs: 60_000, idleMs: 300_000, upstream: request.signal });
		request.init.signal = idle.signal;

		const res = await next();                          // 返回 undefined 则由框架代发
		return helpers.wrapResponseBody(res, idle.pulse, idle.dispose);
	});
}
```

**matcher 三种形态**：

```js
api.fetch.wrap((info) => info.url.includes('/v1/'), handler);       // 函数
api.fetch.wrap({ urlIncludes: '/v1/', method: 'POST' }, handler);   // 声明式
api.fetch.wrap('*', handler);                                       // 全部（慎用）
```

声明式字段：`urlIncludes`、`urlRegex`、`method`、`headers`。

**handler 参数**：

- `request` — 归一后的请求 `{ url, method, headers, signal, input, init }`。`init` 是**可改写的浅拷贝**，mutate 它的 `signal`/`method`/`headers` 即可改请求，不会污染调用方对象。
- `next()` — 交还给框架 / 下一层脚本代发，返回 `Promise<Response>`。
- `helpers` — `{ createIdleSignal, wrapResponseBody }`。

**handler 返回**：

| 返回 | 效果 |
|---|---|
| `undefined` | 你没代发，框架按 `request` 当前状态代发 |
| `Response` | 你已代发或自构造 |

**helpers.createIdleSignal(opts)** — 空闲看门狗：

- `firstByteMs`（默认 60s）：首字节阈值；
- `idleMs`（默认 300s）：空闲阈值，每来一个 chunk 重新上弦；
- `upstream`：可挂外部取消信号联动。

解决「持续吐 token 的长思考流被墙钟总超时误杀」。返回 `{ signal, pulse, dispose }`，`pulse` 喂给 `wrapResponseBody` 用。

**生命周期**：首次注册时装 `globalThis.fetch` 补丁，最后一条规则移除即还原，**卸载即净**；规则按注册顺序派发。

---

## ⑤ api.slot(...) — client 槽位（仅 client 平面）

server 侧调用会直接抛错。形状见 `script-packages.md` 的 client 脚本一节。

---

## 逃生舱与其它

```js
api.ctx                    // cordis 上下文直通（本机信任模型）
api.meta                   // { name, plane, target } 只读
api.log.info/warn/error/debug   // debug 受 dsh-kube-script.debug 控制
api.notify(message, level) // 通知面板/用户，尽力而为
api.env.plane / api.env.debug
```

`api.ctx` 用于「读状态、钩冷门事件」这类读或改的场景。**想「造」新东西时请写成独立插件** —— 脚本的产出是行为差异，插件的产出是可依赖、可分发的东西。

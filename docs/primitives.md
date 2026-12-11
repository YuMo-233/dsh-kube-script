# 四个原语

脚本的 `activate(api)` 拿到四个原语。全部作用于**已经存在的东西**——不新建服务，只改活的实例。

| 原语 | 平面 | 一句话 |
|---|---|---|
| `api.service.patch(name, mutator)` | server | 拿到活服务实例原地改，返回 cleanup 还原 |
| `api.on(event, handler)` | server | 挂在宿主 cordis 事件上，waterfall 语义 |
| `api.fetch.wrap(matcher, handler)` | server | 全局 fetch 拦截，洋葱式，运行时即时生效 |
| `api.config.override(path, value)` | server | 写 profile `cordis.patch.yml` 托管区块，带账本 |
| `api.slot(...)` | client | 往 client 槽位注册 UI 组件 |

逃生舱：`api.ctx` 直通 cordis 上下文（本机信任模型）。

## 事件钩子 `api.on`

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

三条纪律：

1. **不拥有决策就返回 undefined**（透传），别自造对象 —— 自造会顶掉宿主的内建决策字段。
2. **想改就先 `await next()`**，再 spread 它的返回值。
3. **钩子是异步的**，handler 可以是 async；慢 handler 会拖慢事件（这本身就是节奏控制能力）。

## 服务打补丁 `api.service.patch`

```js
export function activate(api) {
	api.service.patch('tools', (tools, ctx) => {
		const original = tools.get;
		tools.get = (name) => { api.log.debug('取工具:', name); return original(name); };
		// 返回 cleanup，隔离/卸载时会调用它把这一层抹掉
		return () => { tools.get = original; };
	});
}
```

要点：

- 服务是**只读属性**，包不成新对象塞回去 —— 能做的只有拿到活实例改它，所以原语叫 `patch` 不叫 `wrap`。
- 同一脚本对同一服务**幂等**：重载不会叠第二层。
- 多个脚本打同一服务时按应用顺序叠加；摘除中间某一层时，插件会先把上面几层还原、摘掉目标层、再按原顺序重打一遍。所以 `mutator` 必须写成「根据当前实例算出该变成什么样」的可重跑逻辑，`cleanup` 必须能只抹掉自己那一层。
- 服务还没提供时自动等它到位再打，不用脚本自己轮询。
- 打补丁失败 = 隔离该脚本 + 报警，不会拖垮别人。

## 配置覆写 `api.config.override`

```js
api.config.override('ui-chat.transcriptView', 'detailed');
```

写进 profile 的 `cordis.patch.yml` 托管区块，账本细节见 [panel.md](panel.md#配置覆写账本)。

## fetch 拦截 `api.fetch.wrap`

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

要点：

- `matcher` 三种形态：函数 `(info) => boolean`、声明式 `{ urlIncludes, urlRegex, method, headers }`、省略或 `'*'` 匹配全部（慎用）。
- `request.init` 是**可改写的浅拷贝**：mutate 它的 `signal` / `method` / `headers` 即可改请求，不会污染调用方对象。
- handler 返回 `undefined` = 你没代发，框架按 `request` 当前状态代发；返回 `Response` = 你已代发或自构造。
- `helpers.createIdleSignal(opts)` 内置空闲看门狗：首字节阈值 `firstByteMs`（默认 60s）+ 空闲阈值 `idleMs`（默认 300s，每来一个 chunk 重新上弦），`upstream` 可挂外部取消信号联动。解决「持续吐 token 的长思考流被墙钟总超时误杀」。
- 首次注册时装 `globalThis.fetch` 补丁，最后一条规则移除即还原，**卸载即净**；规则按注册顺序派发。

## 能力边界

脚本是「修改者」不是「插件」：能钩既有事件、覆既有配置、打既有服务的补丁、填既有槽位、拦既有 fetch；**不能**造新接入点（provide 新服务 / 注册新工具 / 新路由）、不能引入新依赖（client 侧只能 require 页面已打包的模块）。需要这些时，请把脚本「毕业」成独立插件。

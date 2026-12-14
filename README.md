# dsh-kube-script

[![CI](https://github.com/YuMo-233/dsh-kube-script/actions/workflows/node.js.yml/badge.svg)](https://github.com/YuMo-233/dsh-kube-script/actions/workflows/node.js.yml)
[![License](https://img.shields.io/github/license/YuMo-233/dsh-kube-script)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D22.5-blue?logo=node.js&logoColor=white)

**插件更新一次，你的补丁就废一次。**

装好的插件行为不对，上游还没修。你想改一行，就得 fork 整个仓库、或者直接动 `node_modules` 里那个明天会被覆盖的文件。
dsh-kube-script 给这件事另一种做法：`~/.dsh/dsh-kube-script/` 下建一个脚本包，声明它改的是哪个插件，然后写十来行 JS 把行为掰过来。
**不 fork、不改源码、不动 `node_modules`，插件更新也不丢。**

![管理面板](assets/panel.png)

> 名字借自 Minecraft 的 [KubeJS](https://kubejs.com/)——它让你用独立脚本改模组，而不动模组源码。这里改的是 DSH 插件。两者机制不同，只共享这一条设计哲学。

## 安装

已经装过 `@deepseek-ai/dsh` CLI 的话，把 `npx @deepseek-ai/dsh` 换成 `dsh` 即可。

```sh
# 从 GitHub 装（推荐，跟随默认分支）
npx @deepseek-ai/dsh plugin --profile web add github:YuMo-233/dsh-kube-script
```

桌面版用户在插件管理界面里搜 `dsh-kube-script` 安装，或把 `web` 换成 `desktop`。

<details>
<summary>没有 git，或者连不上 GitHub？</summary>

改走 tarball，pnpm 直接下载解压，不需要 git 二进制：

```sh
npx @deepseek-ai/dsh plugin --profile web add https://github.com/YuMo-233/dsh-kube-script/archive/refs/tags/v0.2.1.tar.gz
```

注意这条把版本钉死在 URL 里。升级时把 `v0.2.1` 换成新 tag 重新装一次。

</details>

<details>
<summary>要改这个插件的源码？</summary>

```sh
git clone https://github.com/YuMo-233/dsh-kube-script.git
cd dsh-kube-script
npx @deepseek-ai/dsh plugin --profile web add .
```

pnpm 建软链，改代码重启 DSH 即生效。手改 profile 的 `package.json` 和 `cordis.patch.yml` 是多余且有害的——插件包自带 `dsh.bundle.patch`，装完由 profile 自动登记。

</details>

装完重启 DSH。侧边栏出现「脚本」图标（桌面版），或者直接开 `/dsh-kube-script/panel`。

## 60 秒跑通

建两个文件。`manifest.json` 声明你是谁、改哪个插件：

```json
{
  "target": "dsh-better-edit",
  "author": "you",
  "description": "把每次工具调用的名字打到日志",
  "disabled": false
}
```

`log-tools.js` 干活：

```js
export function activate(api) {
	api.service.patch('tools', (tools) => {
		const original = tools.get;
		tools.get = (name, ...rest) => {
			api.log.info('tool:', name);
			return original(name, ...rest);
		};
		return () => { tools.get = original; };   // 返回还原钩子，禁用/卸载时调用
	});
}
```

放进 `~/.dsh/dsh-kube-script/server_scripts/log-tools/`，面板上点「热重载」，立刻生效。
把 `disabled` 改成 `true` 或者整个目录删掉，再重载一次就干净还原。

`target` 是道门闩：目标插件没装、或者 `targetRange` 版本对不上，这个包就被**整包禁用并在面板报警**，绝不静默失效。它不限制脚本能碰什么——上面那个脚本改的是 DSH 自己的 `tools` 服务，和 `target` 填谁无关。

## 它能干什么

这三个是真实在用的脚本包，都是「上游还没修，先自己补上」：

| 脚本包 | 目标插件 | 修的是什么 | 怎么修的 |
|---|---|---|---|
| `tools-step-admission-fix` | `dsh-better-edit` | DSH 0.2.2-rc.5 步骤准入快照过严，插件在模型响应期间重注册同名工具就间歇性 `unknown tool` | 把准入比对放宽成「定义对象相同即有效」 |
| `claude-hooks-hidden-console` | `dsh-claude-compat` | Windows 下 Claude Code hooks 每跑一次闪一个黑框 | 给 detached 子进程补 `windowsHide` |
| `auto-memory-pending-fix` | `dsh-auto-memory` | 导入角标把 Claude 侧的硬链接副本重复计数，数字虚高 | 只统计真正未同步的条目 |

## 四个原语

脚本的 `activate(api)` 拿到四个原语，全部作用于**已经存在的东西**——不新建服务，只改活的实例：

| 原语 | 一句话 | 典型用途 |
|---|---|---|
| `api.service.patch(name, fn)` | 把插件提供的服务换成你的版本 | 改返回值、加字段、补一个方法 |
| `api.on(event, handler)` | 在别的插件做决定的那一刻插一脚 | 改准入判定、拦下一次调用 |
| `api.fetch.wrap(matcher, fn)` | 在 HTTP 层截别人的请求 | 改 baseURL、mock 响应、加日志 |
| `api.config.override(path, value)` | 改别人 `cordis.patch.yml` 里的配置 | 调默认值，不碰原文件 |

client 平面另有 `api.slot(...)` 往界面槽位挂组件。

每个原语的完整语义、水位线和坑：[**docs/primitives.md**](docs/primitives.md)。

## 不止修 bug

同一套原语也能往上加东西：

- **给插件补一个出口**：拦截 `fetch`，把所有发往官方 API 的请求转到自建网关，插件本身一行不改。
- **给界面加一块**：往 client 槽位注册一个组件，把某个插件没暴露的统计数字显示出来。

## 和 KubeJS 的关系

|  | KubeJS（Minecraft） | dsh-kube-script |
|---|---|---|
| 改什么 | 模组行为 | DSH 插件行为 |
| 怎么改 | 注册表 / 事件总线 | 服务替换 / 事件钩子 / fetch 拦截 |
| 动不动源码 | 不动 | 不动 |
| 脚本语言 | JS（Rhino） | JS（Node ESM） |

除了这条设计哲学，两者没有任何关系。这不是 Minecraft 插件。

## 脚本目录

```
~/.dsh/dsh-kube-script/
├── server_scripts/          # Node 侧，插件加载时激活
│   └── my-fix/
│       ├── manifest.json    # target / targetRange / description / disabled
│       └── fix.js           # export function activate(api) { ... }
└── client_scripts/          # 浏览器侧，页面加载时执行
    └── my-ui/
        ├── manifest.json
        └── ui.js            # 不能 import/export，由 new Function 执行
```

## 深入阅读

| 文档 | 内容 |
|---|---|
| [docs/primitives.md](docs/primitives.md) | 四个原语完整语义、示例、水位线 |
| [docs/pitfalls.md](docs/pitfalls.md) | 11 条硬约束，每条都是真故障换来的 |
| [docs/panel.md](docs/panel.md) | 管理面板、配置覆写账本、HTTP 接口 |

装好插件后，会话技能目录里还会多出一个同名技能 `dsh-kube-script`——AI 不需要你另外教怎么用，它会自己读到。技能正文在 [skill/SKILL.md](skill/SKILL.md)。

## DSH 版本兼容

`package.json` 里声明 `engines.dsh: >=0.2.2-rc.2`，并在 **0.3.0-rc.2** 上实测通过。从 0.2.2-rc.2 起生效的三条宿主变化，插件都处理了：

- **插件路由默认要鉴权**：宿主把 `WebRoute.auth` 的默认值从“公开”改成了 `'required'`。面板路由显式写了 `auth: 'anonymous'`，所以本机 `curl` 直连照旧可用；漏写就是 `401 unauthorized`。
- **宿主不再预读请求体**：派发链路里不再有中间件抢在 handler 前面消费 body，handler 自己读流即可（`readJsonBody` 的写法没变）。
- **client 包的注册 id 必须是裸包名**：`__ModuleLoader__.load({ id })` 的 id 要写裸包名（`dsh-kube-script`）。写成 `dsh-kube-script/client` 会注册进另一个宿主查不到的名称，随后报 `loaded without registering "dsh-kube-script"`，侧边栏脚本页彻底不显示。该条为 0.3.0 上确认（`<包名>/client` 是 require 的 specifier，不是注册 id）。

插件运行期不 import 任何宿主公共包（唯一一处是 `lib/skill.js` 的 JSDoc 类型注解），所以 `dependencies` 保持为空——宿主提供的 cordis 不该被 pnpm 再装一份覆盖掉。

## 开发

```sh
npm test
```

某些沙箱里 `node --test` 的子进程会 `EPERM`，那就逐个跑：

```sh
node test/host.test.mjs
node test/client-slots.test.mjs
```

## License

[MIT](./LICENSE)

# 脚本包结构

## 目录布局

```
~/.dsh/dsh-kube-script/
├── server_scripts/                    # Node 侧执行
│   └── <包名>/
│       ├── manifest.json              # 必需：声明目标插件
│       └── <任意>.js                  # 自动扫描发现，每个 .js 是一个脚本
└── client_scripts/                    # 浏览器侧执行
    └── <包名>/
        ├── manifest.json
        └── <任意>.js
```

包名 = 目录名，面板上显示的就是它。包内所有 `.js` 都会被加载，**不需要在 manifest 里列出来**。

脚本根目录的实际路径由插件在启动时创建，GET `/dsh-kube-script/panel` 返回的 `root` 字段是权威值。

## manifest.json

```json
{
  "target": "some-plugin",
  "targetRange": ">=1.0.0 <2.0.0",
  "description": "让某插件的回复更有人味",
  "author": "YuMo233",
  "disabled": false,
  "profiles": ["desktop"]
}
```

| 字段 | 必填 | 含义 |
|---|---|---|
| `target` | 是 | 目标插件的**包名**（`node_modules/<name>` 的那个 name，不是显示名） |
| `targetRange` | 否 | semver 范围；支持 `^ ~ >= > < <= =` 和空格 AND 组合，如 `">=1.2.0 <2.0.0"` |
| `description` | 否 | 一句话说明，面板会显示 |
| `author` | 否 | **作者署名，写真正写这个脚本的人**。不是工具名（dsh-kube-script 是工具不是作者），也不是来源插件名。沿用别人的脚本请保留原作者 |
| `disabled` | 否 | `true` 则整包不加载；面板的启停开关就是改这个字段 |
| `profiles` | 否 | 白名单，只在指定 profile 下生效 |

失配以**包**为单位：目标未安装或版本不满足，整包禁用 + 日志 + notify 报警，不会半死不活。

## 文件编码

`manifest.json` 必须是**无 BOM 的 UTF-8**。PowerShell 的 `Set-Content` 默认写 BOM，`JSON.parse` 认不了首字节，包状态会永远是 `invalid`：

```powershell
Set-Content -Path manifest.json -Value $json -Encoding utf8NoBOM
```

用写入工具（`write` / `writeFileSync(path, content, 'utf8')`）就没这个问题。

## server 脚本的形状

```js
// server_scripts/my-fix/fix.js —— ESM，必须导出 activate
export function activate(api) {
	api.on('agent/pre-step', async (payload, next) => {
		const decision = await next();
		return { ...decision, delayHint: 800 };
	});
}

// 可选：卸载时清理（插件 reload / 隔离时调用）
export function deactivate() {
	// 插件已经帮你摘掉 api.on / api.service.patch 建的东西，
	// 这里只写你额外申请的、插件管不到的资源的释放。
}
```

**必须是 ESM**：`require(...)` / `module.exports` / `__dirname` 语法合法但运行期报 `require is not defined in ES module scope`。现在扫描阶段就会预检并把这些记号写进包的 `reasons`，不用等它被隔离以后猜。

## client 脚本的形状

```js
// client_scripts/my-ui/stats.js —— 纯脚本体，不能 import/export
const react = require('react');
const primitives = require('@deepseek-ai/dsh-client-ui-primitives');

api.slot('main', { key: 'my-ui' }, function Panel() {
	return react.createElement('div', null, 'hi');
});
```

- 由 `new Function` 执行，**写了 import / export 会在落盘校验阶段就被拒**；
- 只能用 `require()` 取页面**已经打包**的模块（`react`、`@deepseek-ai/dsh-client-ui-primitives` 等），不能引入新依赖；
- client 脚本改动需要**刷新页面**才生效。

## 禁止的事

- **脚本之间禁止互相 import**。脚本是叶子不是构建块 —— 要共享代码就写在同一个脚本里，或者把需求「毕业」成独立插件。
- **不要往 `plugins/` / `node_modules/` 里改任何文件**。那正是本插件存在的理由。

## 何时该「毕业」成插件

脚本能钩既有事件、覆既有配置、打既有服务的补丁、填既有槽位、拦既有 fetch；**不能**造新接入点。以下需求请写独立插件，别硬塞脚本：

- 提供新服务、注册新工具、注册新路由；
- 引入 npm 依赖；
- 需要被别的插件依赖 / 需要独立分发和版本管理。

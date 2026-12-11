/**
 * 随包技能：把 skill/ 目录里的说明书挂到 ctx.skills 上。
 *
 * 为什么内置而不是让用户自己往 <skills 目录> 放一份：
 *   - 技能是「AI 怎么用这个插件」的说明书，属于插件的一部分，应该跟着版本走；
 *   - 用户装插件只做一件事，不该再手动搬一份文件到别的目录；
 *   - 官方 dsh-badge（@deepseek-ai/dsh-skill-badge）就是这么做的，注册一个
 *     SkillProvider 即可，和磁盘上的 skills 目录是多来源合并，不冲突。
 *
 * 加载方式：候选只在 list() 里给出，正文等真正调用时才从磁盘读，所以内容改了
 * 不用重启（provider 每次 get 都重新读文件）。
 */
import { readFile } from 'node:fs/promises';
import { readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const PROVIDER_NAME = 'dsh-kube-script';
const SKILL_NAME = 'dsh-kube-script';
const ASSETS_DIR = fileURLToPath(new URL('../skill/', import.meta.url));
const BODY_PATH = join(ASSETS_DIR, 'SKILL.md');
/** 比磁盘上的用户技能略靠前，比项目内技能靠后：插件自带的说明不该压掉项目自己的约定。 */
const RANK = 500;

/** 从 SKILL.md 的 frontmatter 里取 description；取不到就用内置兜底。 */
function readDescription(body) {
	const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body);
	if (!match) return '';
	const block = match[1];
	// 支持 description: xxx 与 description: > 折叠块两种写法
	const inline = /^description:\s*(.+)$/m.exec(block);
	if (inline && !/^[>|]/.test(inline[1].trim())) return inline[1].trim().replace(/^["']|["']$/g, '');
	const folded = /^description:\s*[>|][-+]?\s*\n((?:[ \t]+.*\n?)+)/m.exec(block);
	if (folded) return folded[1].split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
	return '';
}

const FALLBACK_DESCRIPTION = '使用 dsh-kube-script 插件定制已安装的 DSH 插件：写脚本包、查状态、排查脚本没生效。注意这是 DSH 插件脚本系统，与 Minecraft / KubeJS 无关。';

/**
 * 把技能注册到 ctx.skills。
 *
 * 用 registerProvider 而不是 ctx.skills.register()：前者带 list/get 的惰性语义，
 * 正文按需读盘，改 SKILL.md 立即可见；后者要一次性把 content 塞进去。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{info?: Function, warn?: Function, error?: Function}} logger
 */
export function registerSkill(ctx, logger) {
	if (!existsSync(BODY_PATH)) {
		logger?.warn?.(`[${PROVIDER_NAME}] 随包技能缺失（${BODY_PATH}），技能目录里不会出现该技能`);
		return;
	}
	const resourceBase = { kind: 'directory', path: ASSETS_DIR };
	const provider = {
		name: PROVIDER_NAME,
		async list() {
			const body = await readFile(BODY_PATH, 'utf8');
			return [{
				name: SKILL_NAME,
				description: readDescription(body) || FALLBACK_DESCRIPTION,
				invocation: { modelInvocable: true, userInvocable: true },
				provider: PROVIDER_NAME,
				source: 'bundled',
				resourceBase,
				rank: RANK,
				locator: BODY_PATH
			}];
		},
		async get() {
			const body = await readFile(BODY_PATH, 'utf8');
			// frontmatter 是给磁盘扫描器看的，正文里去掉，避免重复展示
			const stripped = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
			return {
				name: SKILL_NAME,
				description: readDescription(body) || FALLBACK_DESCRIPTION,
				invocation: { modelInvocable: true, userInvocable: true },
				provider: PROVIDER_NAME,
				source: 'bundled',
				resourceBase,
				content: stripped
			};
		}
	};
	try {
		// 技能服务可能晚于本插件就位，用 ctx.inject 等它；注册失败不影响插件主体功能。
		ctx.inject(['skills'], (scope) => {
			try {
				scope.skills.registerProvider(() => provider);
			} catch (error) {
				logger?.error?.(`[${PROVIDER_NAME}] 技能注册失败（技能目录里不会出现该技能，插件其余功能不受影响）:`, error?.stack ?? error);
			}
		});
	} catch (error) {
		logger?.error?.(`[${PROVIDER_NAME}] 技能服务不可用（技能目录里不会出现该技能，插件其余功能不受影响）:`, error?.stack ?? error);
	}
}

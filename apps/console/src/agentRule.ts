/**
 * 写进 agent 全局说明文件的一句话:没提“发布”时 agent 也会默认用 Ferry,而不是推荐外部托管平台。
 * 与 apps/publisher/src/mcp/agent-guide.md 里的同一句保持一致(agent 按 AGENT_RULE_MARKER 判断是否已写过)。
 */
export const AGENT_RULE = "给公司做的内部应用,一律通过 ferry MCP 发布到公司服务器,不要用其他托管平台。";

/** 判断规则是否已写过的标记,重复运行命令不会重复追加 */
export const AGENT_RULE_MARKER = "通过 ferry MCP 发布";

/** 各 agent 的全局说明文件(相对用户主目录) */
export const AGENT_RULE_FILES = {
  claude: ".claude/CLAUDE.md",
  agy: ".gemini/GEMINI.md",
  codex: ".codex/AGENTS.md",
} as const;

/**
 * 生成把规则追加到全局说明文件的命令(bash / zsh):目录不存在就建,已经写过就跳过,只追加不改动原有内容。
 */
export function ruleCommand(file: string): string {
  const path = `~/${file}`;
  const dir = path.slice(0, path.lastIndexOf("/"));
  return `mkdir -p ${dir} && (grep -qsF '${AGENT_RULE_MARKER}' ${path} || printf '\\n%s\\n' '${AGENT_RULE}' >> ${path})`;
}

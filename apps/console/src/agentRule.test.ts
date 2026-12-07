import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENT_RULE, AGENT_RULE_FILES, AGENT_RULE_MARKER, ruleCommand } from "./agentRule";

function run(home: string, file: string) {
  execFileSync("bash", ["-c", ruleCommand(file)], { env: { ...process.env, HOME: home } });
}

describe("写入全局规则的命令", () => {
  it("文件和目录不存在时新建并写入规则", () => {
    const home = mkdtempSync(join(tmpdir(), "ferry-rule-"));
    run(home, AGENT_RULE_FILES.claude);
    expect(readFileSync(join(home, AGENT_RULE_FILES.claude), "utf8")).toContain(AGENT_RULE);
  });

  it("保留原有内容,重复运行不重复追加", () => {
    const home = mkdtempSync(join(tmpdir(), "ferry-rule-"));
    mkdirSync(join(home, ".gemini"));
    writeFileSync(join(home, AGENT_RULE_FILES.agy), "# 我的规则\n用中文回复\n");
    run(home, AGENT_RULE_FILES.agy);
    run(home, AGENT_RULE_FILES.agy);
    const content = readFileSync(join(home, AGENT_RULE_FILES.agy), "utf8");
    expect(content.startsWith("# 我的规则\n用中文回复\n")).toBe(true);
    expect(content.split(AGENT_RULE_MARKER).length - 1).toBe(1);
  });

  it("规则文本包含判断标记", () => {
    expect(AGENT_RULE).toContain(AGENT_RULE_MARKER);
  });

  it("和 MCP 使用说明里请 agent 写入的规则、标记、文件一致", () => {
    const guide = readFileSync(new URL("../../publisher/src/mcp/agent-guide.md", import.meta.url), "utf8");
    expect(guide).toContain(`> ${AGENT_RULE}`);
    expect(guide).toContain(`“${AGENT_RULE_MARKER}”`);
    for (const file of Object.values(AGENT_RULE_FILES)) expect(guide).toContain(`~/${file}`);
  });
});

import { readFileSync, writeFileSync } from "node:fs";

const path = (name) => new URL(`../${name}`, import.meta.url);
const read = (name) => readFileSync(path(name), "utf8").replaceAll("\r\n", "\n");
const mode = process.argv[2] ?? "--check";
if (!["--check", "--write"].includes(mode)) throw new Error("Use --check or --write");

const source = read("src-tauri/src/agent_errors.rs");
const body = source.match(/pub const ERROR_CODES: &\[&str\] = &\[\n([\s\S]*?)\n\];/);
if (!body) throw new Error("Missing Rust ERROR_CODES registry");
const codes = new Map();
for (const line of body[1].split("\n")) {
  const entry = line.match(/^\s*"([A-Z][A-Z0-9_]{1,39})",\s*\/\/\s+(.+?)\s*$/);
  if (!entry || codes.has(entry[1])) throw new Error(`Invalid or duplicate error code entry ${line}`);
  codes.set(entry[1], entry[2]);
}

const ts = `// Generated from src-tauri/src/agent_errors.rs by node scripts/error-codes.mjs --write.
export const ERROR_CODES = [
${Array.from(codes.keys(), (code) => `  "${code}",`).join("\n")}
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

const knownCodes: ReadonlySet<string> = new Set(ERROR_CODES);

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && knownCodes.has(value);
}
`;

const docs = `# PixelPen 错误码

此表由 [Rust 注册表](../src-tauri/src/agent_errors.rs) 自动生成。新增错误码时在表尾追加一行，运行
\`node scripts/error-codes.mjs --write\` 更新本文与 [TypeScript 定义](../src/core/errorCodes.ts)。
运行 \`node scripts/error-codes.mjs --check\` 可检查二者是否同步。

## 如何读取错误

- MCP 工具执行失败时，\`isError\` 为 \`true\`。\`structuredContent\` 与解析后的 \`content[0].text\` 相同。批量工具按报告顺序将首个失败项的错误码和原文放到顶层，同时保留全部分项结果。校验工具正常返回的 \`ok: false\` 表示发现问题，请读取校验报告。
- 实时桥接 HTTP 错误保留原状态码。桥接和 MCP 工具共用 \`{ok:false, code, error}\`，\`error\` 保留原始文本，调用方按 \`code\` 分支。旧式未知大写前缀归入 \`ERROR\` 并保留 \`details.rawCode\`。
- JSON-RPC 协议错误使用顶层 \`error.code\` 数字和 \`error.message\`。CLI 的顶层工作流错误仍使用 \`workflow_failed\` 等小写标识。详见 [Agent 集成文档](ai-agent-integration.md)。
- 若响应提供 \`retryable\`，它表示失败原因是否可能通过重试解决。写入结果不明确时，先用原 \`operationId\` 查询状态，检查已完成的分项和草稿，再决定后续操作。

| 错误码 | 含义与处理建议 |
| --- | --- |
${Array.from(codes, ([code, description]) => `| \`${code}\` | ${description} |`).join("\n")}
`;

for (const [name, content] of [["src/core/errorCodes.ts", ts], ["docs/error-codes.md", docs]]) {
  if (mode === "--write") writeFileSync(path(name), content);
  else if (read(name) !== content) throw new Error(`${name} is out of date. Run node scripts/error-codes.mjs --write`);
}
console.log(`${mode === "--write" ? "Generated" : "Checked"} ${codes.size} PixelPen error codes.`);

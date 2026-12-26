/**
 * 工具名归一。
 *
 * 同一件事在不同 harness 里大小写不同：Claude Code 是 `Bash / Read / Edit / Write`，
 * pi 的 session 里是小写 `bash / read / edit / write`。不归一的话，同一份契约
 * （requiredTools: [Bash]）会把 pi 的轨迹误判成"缺少必需工具"。
 *
 * 约定：契约与事件流里统一使用 Claude Code 风格的规范名（首字母大写）；
 * 适配层导入时归一，判分器比较前再归一一次兜底（老事件流 / 手写事件流）。
 */
const TOOL_ALIASES: Readonly<Record<string, string>> = {
  bash: 'Bash',
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  grep: 'Grep',
  glob: 'Glob',
  ls: 'LS',
}

export function canonicalToolName(name: string): string {
  return TOOL_ALIASES[name.toLowerCase()] ?? name
}

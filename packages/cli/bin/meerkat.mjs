#!/usr/bin/env node
// 仓库内 bin shim：clone 后 `pnpm install && pnpm build && npx meerkat demo` 直接走这里。
// 发布到 npm 的 @meerkat-labs/cli 直接把 bin 指向 ./dist/index.js，不经过此文件。
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url))
if (!existsSync(entry)) {
  console.error('找不到 meerkat 构建产物：packages/cli/dist/index.js\n请先运行 pnpm install && pnpm build，再执行 npx meerkat demo')
  process.exit(2)
}
await import(entry)

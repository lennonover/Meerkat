import type { Event } from '@meerkat/core'

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

export function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

export function timeOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/** 事件体（去掉由导入器统一分配的 base 字段） */
export type EventBody = Event extends infer E
  ? E extends Event
    ? Omit<E, 'schema_version' | 'event_id' | 'execution_id' | 'seq' | 't'>
    : never
  : never

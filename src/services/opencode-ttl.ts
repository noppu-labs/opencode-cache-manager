import { ANTHROPIC_TTLS } from '../constants/anthropic.ts';
import { isRecord } from '../utils/is-record.ts';

type OpenCodeTtl = (typeof ANTHROPIC_TTLS)[number];

const isOpenCodeTtl = (value: unknown): value is OpenCodeTtl =>
  ANTHROPIC_TTLS.some((ttl) => ttl === value);

/** Pushes the `ttl` of a node's ephemeral `cache_control`, if it has one. */
function collectBlock(node: unknown, ttls: unknown[]): void {
  if (!isRecord(node)) return;
  const control = node.cache_control;
  if (isRecord(control) && control.type === 'ephemeral') ttls.push(control.ttl);
}

/** Collects a tool's ttl and that of any nested namespace `tools`. */
function collectTool(tool: unknown, ttls: unknown[]): void {
  collectBlock(tool, ttls);
  if (!isRecord(tool) || !Array.isArray(tool.tools)) return;
  for (const child of tool.tools) collectTool(child, ttls);
}

/**
 * The TTL OpenCode set on a Claude request's breakpoints: the shared `ttl` when the body has at
 * least one ephemeral breakpoint, each carries a `ttl`, and all are the same Anthropic value.
 * `undefined` for no breakpoints, a missing, mixed or unknown `ttl`, so the plugin's mode applies.
 */
function openCodeMode(body: Record<string, unknown>): OpenCodeTtl | undefined {
  const ttls: unknown[] = [];

  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) collectTool(tool, ttls);
  }
  if (Array.isArray(body.system)) {
    for (const block of body.system) collectBlock(block, ttls);
  }
  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      collectBlock(message, ttls);
      if (isRecord(message) && Array.isArray(message.content)) {
        for (const part of message.content) collectBlock(part, ttls);
      }
    }
  }

  const [first] = ttls;
  if (!isOpenCodeTtl(first)) return undefined;
  return ttls.every((ttl) => ttl === first) ? first : undefined;
}

export { openCodeMode };

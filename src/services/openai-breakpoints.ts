import { isRecord } from '../utils/is-record.ts';

type Rec = Record<string, unknown>;

const BREAKPOINT = 'prompt_cache_breakpoint';

/** Every node that can carry a breakpoint, in request order: tools, chat messages and parts, Responses items, parts and tool output parts. */
function breakpointCarriers(body: Rec): Rec[] {
  const carriers: Rec[] = [];
  for (const key of ['tools', 'messages', 'input']) {
    const list = body[key];
    if (!Array.isArray(list)) continue;
    for (const node of list) {
      if (!isRecord(node)) continue;
      carriers.push(node);
      for (const parts of [node.content, node.output]) {
        if (Array.isArray(parts)) carriers.push(...parts.filter((part) => isRecord(part)));
      }
    }
  }
  return carriers;
}

/** Removes `prompt_cache_breakpoint` from tools, chat messages and parts, and Responses items, parts and tool output parts, except on `keep`. */
function stripBreakpoints(body: Rec, keep?: Rec): boolean {
  let changed = false;
  for (const node of breakpointCarriers(body)) {
    if (node !== keep && BREAKPOINT in node) {
      delete node.prompt_cache_breakpoint;
      changed = true;
    }
  }
  return changed;
}

/** The last node of `body` in request order that carries a `prompt_cache_breakpoint`. */
function latestBreakpoint(body: Rec): Rec | undefined {
  return breakpointCarriers(body).findLast((node) => BREAKPOINT in node);
}

export { latestBreakpoint, stripBreakpoints };

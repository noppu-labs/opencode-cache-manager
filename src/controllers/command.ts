import {
  globalOnlyChanged,
  globalOnlyPart,
  withoutGlobalOnly,
  type Settings,
} from '../config/settings.ts';
import type { SettingsStore } from '../services/settings-store.ts';
import { parseCommandArg } from './command-args.ts';

const INVALID_ARGUMENT_TEXT =
  'Unknown cache argument. Use `5m`, `1h`, `hybrid`, `keepalive on|off`, ' +
  '`pings <0-100>`, `min <tokens|50k>`, `savings on|off`, `websocket on|off` (all sessions), ' +
  '`status`, or `reset`, ' +
  'or run `/cache-manager` with no argument to toggle this session between 5m and 1h.';

function describeGlobalOnly(settings: Settings): string {
  return `websocket ${settings.websocket ? 'on' : 'off'}`;
}

function describeSettings(settings: Settings): string {
  return (
    `mode ${settings.mode}, keepalive ${settings.keepalive ? 'on' : 'off'}, ` +
    `max pings ${settings.maxPings}, min context ${settings.minContextTokens} tokens, ` +
    `savings ${settings.savings ? 'on' : 'off'}, ${describeGlobalOnly(settings)}`
  );
}

interface CommandDeps {
  store: SettingsStore;
  /** Applies a settings change to the keepalive schedule and tells the TUI. */
  settingsChanged: (sessionID: string | null) => Promise<unknown>;
  /** Shows `text` in the session without resuming it. */
  say: (sessionID: string, text: string) => Promise<unknown>;
  /** Applies a stored `websocket` change to the providers. */
  transportChanged: () => Promise<unknown>;
}

interface CacheManagerCommand {
  description: string;
  execute: (input: { sessionID: string; prompt: unknown }) => Promise<void>;
  name: string;
}

/**
 * The `/cache-manager` command: typed arguments edit the current session's settings,
 * except the global-only `websocket`, which edits the global layer.
 */
function createCacheManagerCommand({
  store,
  settingsChanged,
  say,
  transportChanged,
}: CommandDeps): CacheManagerCommand {
  return {
    description:
      "Manage this session's prompt cache (5m | 1h | hybrid | keepalive on|off | pings N | min N | savings on|off | websocket on|off | status | reset)",
    async execute(input: { sessionID: string; prompt: unknown }): Promise<void> {
      const { sessionID } = input;
      const action = parseCommandArg(input.prompt);

      switch (action.type) {
        case 'status': {
          await say(
            sessionID,
            `Session cache settings: ${describeSettings(await store.effective(sessionID))}.`
          );
          return;
        }
        case 'invalid': {
          await say(sessionID, INVALID_ARGUMENT_TEXT);
          return;
        }
        case 'reset': {
          await store.resetSession(sessionID);
          await settingsChanged(sessionID);
          await say(
            sessionID,
            `Session cache settings reset: ${describeSettings(await store.effective(sessionID))}.`
          );
          return;
        }
        case 'toggle': {
          const { mode } = await store.effective(sessionID);
          await store.setSession(sessionID, { mode: mode === '5m' ? '1h' : '5m' });
          break;
        }
        case 'set': {
          const sessionPart = withoutGlobalOnly(action.patch);
          const globalPart = globalOnlyPart(action.patch);
          if (Object.keys(sessionPart).length > 0) await store.setSession(sessionID, sessionPart);
          if (Object.keys(globalPart).length > 0) {
            const previous = await store.setGlobal(globalPart);
            if (globalOnlyChanged(previous, store.global())) await transportChanged();
          }
          if (Object.keys(sessionPart).length === 0) {
            await settingsChanged(sessionID);
            await say(
              sessionID,
              `Global cache settings updated: ${describeGlobalOnly(store.global())} (all sessions).`
            );
            return;
          }
          break;
        }
        default: {
          throw new Error(`unknown action: ${String(action satisfies never)}`);
        }
      }
      await settingsChanged(sessionID);
      await say(
        sessionID,
        `Session cache settings updated: ${describeSettings(await store.effective(sessionID))}.`
      );
    },
    name: 'cache-manager',
  };
}

export type { CacheManagerCommand, CommandDeps };
export { createCacheManagerCommand };

import {
  globalOnlyPart,
  mergeSettings,
  withoutGlobalOnly,
  type SettingsPatch,
} from '../config/settings.ts';
import { parseCommandArg } from '../controllers/command-args.ts';
import type { CacheTtlRpcClient } from '../rpc.ts';
import { errorMessage, formatTokens } from '../utils/format.ts';
import { FIELD_INFO, FIELDS, formatValue, type Toast } from './picker.ts';

const USAGE =
  'Usage: /cache-manager [5m | 1h | hybrid | keepalive on|off | pings <n> | min <n|nk> | savings on|off | websocket on|off | reset | status]';
const NO_SESSION = 'Open a session to change session cache settings.';

interface CommandRunnerDeps {
  rpc: CacheTtlRpcClient;
  toast: Toast;
  currentSessionID: () => string | undefined;
  openPicker: () => Promise<void>;
}

/**
 * Runs the TUI `/cache-manager` command. With no argument it opens the picker;
 * a typed argument is applied to the current session directly, except the
 * global-only `websocket`, which goes to the global layer and needs no open
 * session. Errors become an error toast.
 */
function createCommandRunner({ rpc, toast, currentSessionID, openPicker }: CommandRunnerDeps) {
  const toastChanges = (sessionPart: SettingsPatch, globalPart: SettingsPatch): void => {
    for (const field of FIELDS) {
      const message =
        describeChange('Session', field, sessionPart) ??
        describeChange('Global', field, globalPart);
      if (message !== undefined) toast(message, 'success');
    }
  };

  const runTyped = async (input: string): Promise<void> => {
    const action = parseCommandArg(input);
    if (action.type === 'toggle') {
      await openPicker();
      return;
    }
    if (action.type === 'invalid') {
      toast(USAGE, 'warning');
      return;
    }
    const sessionID = currentSessionID();
    if (sessionID === undefined) {
      // A global-only change needs no session: it goes to the default instance.
      if (action.type !== 'set' || Object.keys(withoutGlobalOnly(action.patch)).length > 0) {
        toast(NO_SESSION, 'warning');
        return;
      }
      const globalPart = globalOnlyPart(action.patch);
      await rpc.setGlobal({ patch: globalPart });
      toastChanges({}, globalPart);
      return;
    }

    if (action.type === 'status') {
      const { global, session } = await rpc.getSettings({ sessionID });
      const settings = mergeSettings(global, session ?? {});
      toast(
        `Session cache: TTL ${settings.mode}, keepalive ${formatValue('keepalive', settings.keepalive)}, pings ${settings.maxPings}, min context ${formatTokens(settings.minContextTokens)}, savings ${formatValue('savings', settings.savings)}, WebSocket ${formatValue('websocket', settings.websocket)}.`,
        'info'
      );
      return;
    }
    if (action.type === 'reset') {
      await rpc.resetSession({ sessionID });
      toast('Session cache settings reset to global.', 'success');
      return;
    }

    const sessionPart = withoutGlobalOnly(action.patch);
    const globalPart = globalOnlyPart(action.patch);
    if (Object.keys(sessionPart).length > 0) {
      await rpc.setSession({ patch: sessionPart, sessionID });
    }
    if (Object.keys(globalPart).length > 0) {
      await rpc.setGlobal({ patch: globalPart, sessionID });
    }
    toastChanges(sessionPart, globalPart);
  };

  return async (input?: string): Promise<void> => {
    try {
      await runTyped(input ?? '');
    } catch (error) {
      toast(`Cache Manager error: ${errorMessage(error)}`, 'error');
    }
  };
}

function describeChange(
  scope: 'Session' | 'Global',
  field: (typeof FIELDS)[number],
  patch: SettingsPatch
): string | undefined {
  const value = patch[field];
  if (value === undefined) return undefined;
  return `${scope} ${FIELD_INFO[field].label} set to ${formatValue(field, value)}.`;
}

export type { CommandRunnerDeps };
export { createCommandRunner };

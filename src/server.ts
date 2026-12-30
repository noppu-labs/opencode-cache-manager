import { randomUUID } from 'node:crypto';

import { Plugin } from '@opencode/plugin';
import type { RpcHandlers, RpcRegistration } from '@opencode/plugin/promise/rpc';

import { pluginOptions, settingsFromOptions } from './config/settings.ts';
import { DEBUG_INSTANCE_ID_CHARS } from './constants/debug.ts';
import { PING_PROMPT } from './constants/keepalive.ts';
import { MODELS_DEV_FETCH_TIMEOUT_MS } from './constants/savings.ts';
import { createCacheManagerCommand } from './controllers/command.ts';
import { createRpcHandlers } from './controllers/rpc-handlers.ts';
import { createRequestHook } from './middleware/request.ts';
import { createResponseHook } from './middleware/response.ts';
import { createWsHandshakeHook } from './middleware/ws-handshake.ts';
import { createWsReceiveHook } from './middleware/ws-receive.ts';
import { createWsSendHook } from './middleware/ws-send.ts';
import type { KeepaliveSnapshot, PrimaryMessages } from './models/keepalive.ts';
import { CacheTtlRpc } from './rpc.ts';
import { resumeUnderConfig } from './services/classify.ts';
import { fetchJson } from './services/fetch-json.ts';
import { KeepaliveEngine } from './services/keepalive-engine.ts';
import { KEEPALIVE_KEY_PREFIX, KeepaliveStore } from './services/keepalive-store.ts';
import { LEDGER_KEY_PREFIX, LedgerStore } from './services/ledger-store.ts';
import { PriceBook, toCatalogModels } from './services/model-prices.ts';
import { ModelsDevPrices } from './services/models-dev.ts';
import { releasesMessages } from './services/ping-alignment.ts';
import { PingTracker } from './services/ping-tracker.ts';
import { ProfileStore } from './services/profile-store.ts';
import { SavingsLedger } from './services/savings-ledger.ts';
import {
  SESSION_KEY_PREFIX,
  SettingsStore,
  sweepDeletedSessions,
} from './services/settings-store.ts';
import { PROCESS_BACK_OFF, SocketTurns } from './services/socket-turns.ts';
import { providersToForceHttp, toTransportProviders } from './services/transport.ts';
import { configureDebugLog, dbg } from './utils/debug-log.ts';
import { errorMessage } from './utils/format.ts';
import { isProcessAlive } from './utils/is-process-alive.ts';

/**
 * Registers a hook a host may not have: the socket hooks are experimental, and a host without them, or
 * without the provider transform, may reject the registration.
 */
async function optionalHook(register: () => Promise<unknown>): Promise<void> {
  try {
    await register();
  } catch {
    // That part then does nothing (socket turns go out as the host builds them); the rest is unaffected.
  }
}

/**
 * Server entrypoint for the prompt-cache plugin.
 *
 * Registers a `/cache-manager` command and an `http.request` hook that rewrites
 * `cache_control.ttl` using layered settings (built-in defaults, plugin options,
 * global, per-session). An RPC surface (`getSettings` / `setGlobal` /
 * `setSession` / `resetSession`) with a `settings.updated` event lets the TUI
 * drive the same settings through an interactive modal. The WebSocket hooks
 * rewrite and observe the native `openai` provider's socket turns, which skip the
 * HTTP hooks; keepalive pings stay on HTTP.
 *
 * It also observes Anthropic responses and keeps each session's prompt cache
 * warm with transient pings (see `services/keepalive-engine.ts`), publishing
 * per-session state through `getKeepalive` and the `keepalive.updated` event,
 * with what the pings cost and saved (see `services/savings-ledger.ts`).
 */
export default Plugin.define({
  id: 'opencode-cache-manager',
  async setup(ctx) {
    const store = new SettingsStore(ctx.storage, settingsFromOptions(ctx.options));
    await store.load();
    const options = pluginOptions(ctx.options);
    configureDebugLog(options.debug);
    // The logger module is shared by every instance in the process, so the ID is per setup.
    const instance = randomUUID().slice(0, DEBUG_INSTANCE_ID_CHARS);
    const profiles = new ProfileStore(ctx.storage);
    await profiles.load();

    /*
     * Referenced from inside its own handlers so they can emit the update
     * event; declared before the `await` to avoid a temporal-dead-zone hazard.
     */
    let rpcRegistration: RpcRegistration<typeof CacheTtlRpc> | undefined;
    const pings = new PingTracker();
    const primaryMessages = new Map<string, PrimaryMessages>();
    const turns = new SocketTurns({ backOff: PROCESS_BACK_OFF, now: () => Date.now() });
    const answeredElsewhere = new WeakSet<Request>();
    const cachingOff = new WeakSet<Request>();

    const modelsDev = options.modelsDevPrices
      ? new ModelsDevPrices({
          fetchJson: async (url) => fetchJson(url, MODELS_DEV_FETCH_TIMEOUT_MS),
          kv: ctx.storage,
          now: () => Date.now(),
        })
      : undefined;
    const prices = new PriceBook({
      listModels: async () => {
        const { data } = await ctx.model.list();
        return toCatalogModels(data);
      },
      ...(modelsDev
        ? { fallback: async (names: readonly string[]) => modelsDev.match(names) }
        : {}),
    });
    void prices.prefetch();
    // Bound once the engine exists: the ledger is built first, since the engine takes it as a dep.
    const ledgerChanged: { refresh?: (sessionID: string) => void } = {};
    const savings = new SavingsLedger({
      onChange: (sessionID) => {
        ledgerChanged.refresh?.(sessionID);
      },
      prices,
      store: new LedgerStore(ctx.storage),
    });

    const keepaliveStore = new KeepaliveStore(ctx.storage, {
      directory: ctx.location.directory,
      isAlive: isProcessAlive,
      pid: process.pid,
    });
    const engine = new KeepaliveEngine({
      clearTimer: (handle) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the engine only passes back handles that setTimer above returned
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
      isChild: async (sessionID) => {
        const session = await ctx.session.get({ sessionID });
        return Boolean(session.parentID);
      },
      now: () => Date.now(),
      onChange: (snapshot: KeepaliveSnapshot) => {
        if (releasesMessages(snapshot, Date.now())) {
          primaryMessages.delete(snapshot.sessionID);
          turns.drop(snapshot.sessionID);
        }
        void Promise.resolve(rpcRegistration?.events.emit('keepalive.updated', snapshot)).catch(
          () => {}
        );
      },
      persist: keepaliveStore,
      ping: async (sessionID) =>
        pings.send(sessionID, async () => ctx.session.generate({ prompt: PING_PROMPT, sessionID })),
      savings,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      settings: async (sessionID) => store.effective(sessionID),
    });
    ledgerChanged.refresh = (sessionID) => {
      engine.refresh(sessionID);
    };

    /** Applies a settings change to the keepalive schedule and tells the TUI. */
    const settingsChanged = async (sessionID: string | null): Promise<object> => {
      await engine.reevaluate(sessionID ?? undefined);
      await rpcRegistration?.events.emit('settings.updated', { sessionID });
      /*
       * RPC output schemas are `object`; returning undefined would fail host
       * output validation (rpc.invalid_output). Handlers return an empty object.
       */
      return {};
    };

    /** The `websocket` value the provider transform last ran with; undefined until it first runs. */
    let appliedWebsocket: boolean | undefined;

    /**
     * Re-reads the stored global layer and reloads the providers unless the transform last ran with the
     * same `websocket`; a host without `ctx.provider` only re-reads.
     */
    const transportChanged = async (): Promise<void> => {
      try {
        await store.load();
        if (store.global().websocket !== appliedWebsocket) await ctx.provider?.reload();
      } catch (error) {
        // The setting is stored; it applies when the providers are next built.
        // oxlint-disable-next-line no-console -- server plugins have no log API; the host's docs use console, which lands in its log
        console.warn('[opencode-cache-manager] provider reload failed:', error);
      }
    };

    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the host types handler inputs as unknown, while the handlers take the shapes the method schemas validate
      const handlers = createRpcHandlers({
        engine,
        settingsChanged,
        store,
        transportChanged,
      }) as RpcHandlers<typeof CacheTtlRpc>;
      rpcRegistration = await ctx.rpc.register(CacheTtlRpc, handlers);
    } catch {
      // RPC is optional (older hosts / headless runs): keep command + hook.
    }

    await ctx.command.transform((editor) => {
      editor.add(
        createCacheManagerCommand({
          say: async (sessionID, text) => ctx.session.synthetic({ resume: false, sessionID, text }),
          settingsChanged,
          store,
          transportChanged,
        })
      );
    });

    await optionalHook(async () =>
      ctx.provider?.transform((editor) => {
        appliedWebsocket = store.global().websocket;
        if (appliedWebsocket || !options.openaiCompatible) return;
        try {
          const forced = providersToForceHttp(
            toTransportProviders(editor.list()),
            options.cacheProfiles
          );
          for (const providerID of forced) {
            editor.update(providerID, (provider) => {
              provider.settings = { ...provider.settings, transport: 'http' };
            });
          }
          if (forced.length > 0) dbg('transport.forced', { instance, providers: forced });
        } catch (error) {
          // The providers stay as built: a throw here would break the host's provider build.
          dbg('transport.failed', { error: errorMessage(error), instance });
        }
      })
    );

    await ctx.session.hook(
      'http.request',
      createRequestHook({
        answeredElsewhere,
        cachingOff,
        engine,
        options,
        pings,
        primaryMessages,
        profiles,
        store,
      })
    );
    await ctx.session.hook(
      'http.response',
      createResponseHook({ answeredElsewhere, cachingOff, engine, options, pings, profiles })
    );
    await optionalHook(async () =>
      ctx.session.hook('experimental.ws.handshake', createWsHandshakeHook({ options, turns }))
    );
    await optionalHook(async () =>
      ctx.session.hook(
        'experimental.ws.send',
        createWsSendHook({ engine, options, primaryMessages, profiles, store, turns })
      )
    );
    await optionalHook(async () =>
      ctx.session.hook(
        'experimental.ws.receive',
        createWsReceiveHook({ engine, options, profiles, turns })
      )
    );

    const getSession = async (sessionID: string): Promise<unknown> =>
      ctx.session.get({ sessionID });
    void sweepDeletedSessions(ctx.storage, getSession, [
      SESSION_KEY_PREFIX,
      LEDGER_KEY_PREFIX,
      KEEPALIVE_KEY_PREFIX,
    ]).catch(() => {});

    dbg('plugin.setup', { directory: ctx.location.directory, instance });

    // Pings go out unaligned until the session's next request: `primaryMessages` is never stored.
    void keepaliveStore
      .restorable(Date.now(), (record) =>
        resumeUnderConfig(record, {
          openaiWires: options.openaiCompatible,
          patterns: options.cacheProfiles,
        })
      )
      .then(async (sessions) => {
        dbg('plugin.restorable', {
          directory: ctx.location.directory,
          instance,
          sessions: sessions.map(({ sessionID }) => sessionID),
        });
        await Promise.all(
          sessions.map(async ({ record, sessionID }) => engine.restore(sessionID, record))
        );
      })
      .catch(() => {});

    return () => {
      // Logging stays configured: other instances in the process may still be running.
      dbg('plugin.dispose', { instance });
      engine.dispose();
      primaryMessages.clear();
      turns.clear();
    };
  },
});

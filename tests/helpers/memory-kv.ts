import type { KV, ScannableKV } from '../../src/models/storage.ts';

/** In-memory plugin storage covering both `KV` (settings store) and `ScannableKV` (startup sweep). */
function memoryKv() {
  const data = new Map<string, unknown>();
  const kv: KV & ScannableKV = {
    get: async (key) => data.get(key),
    set: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
    scan: async ({ prefix }) => ({
      entries: [...data.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })),
    }),
  };
  return { kv, data };
}

/** Past this many failed reads `outageKv` answers as if nothing were stored, so a read loop ends and fails its test. */
const MAX_FAILED_READS = 50;

/** In-memory storage that starts out unreadable: `get` rejects at once until `recover()`. */
function outageKv() {
  const { kv, data } = memoryKv();
  const read = kv.get;
  let down = true;
  let reads = 0;
  kv.get = async (key) => {
    reads += 1;
    if (!down) return read(key);
    if (reads > MAX_FAILED_READS) return undefined;
    throw new Error('storage down');
  };
  return {
    data,
    kv,
    get reads() {
      return reads;
    },
    recover() {
      down = false;
    },
  };
}

export { memoryKv, outageKv };

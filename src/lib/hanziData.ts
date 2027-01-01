export interface CharData {
  strokes: string[];
  medians: number[][][];
  radStrokes?: number[];
}

/**
 * 笔顺数据在构建时随 `dist/hanzi-writer-data/` 内联（见 vite.config.ts 的
 * copy-hanzi-data 插件），断网也能用。开发模式下本地文件尚未落盘，因此仍保留
 * CDN 回退：优先本地、失败才走 CDN。
 */
const LOCAL_DATA_BASE = `${import.meta.env.BASE_URL}hanzi-writer-data/`;

const CDN_HOSTS = [
  'https://cdn.jsdelivr.net/npm/hanzi-writer-data@2.0.1',
  'https://fastly.jsdelivr.net/npm/hanzi-writer-data@2.0.1',
  'https://unpkg.com/hanzi-writer-data@2.0.1',
];

const cache = new Map<string, CharData>();
const pending = new Map<string, Promise<CharData>>();

function isValid(data: CharData): boolean {
  return Array.isArray(data.strokes) && data.strokes.length > 0;
}

async function fetchFromLocal(char: string): Promise<CharData> {
  const res = await fetch(`${LOCAL_DATA_BASE}${encodeURIComponent(char)}.json`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as CharData;
  if (!isValid(data)) throw new Error('Invalid stroke data');
  return data;
}

async function fetchFromCdn(char: string): Promise<CharData> {
  let lastError: unknown;
  for (const host of CDN_HOSTS) {
    try {
      const res = await fetch(`${host}/${encodeURIComponent(char)}.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as CharData;
      if (!isValid(data)) throw new Error('Invalid stroke data');
      return data;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error('Failed to load stroke data');
}

async function fetchCharData(char: string): Promise<CharData> {
  // 离线优先：构建产物已内联全量笔顺数据；仅当本地缺失（开发模式或极端情况）才回退 CDN。
  try {
    return await fetchFromLocal(char);
  } catch {
    return fetchFromCdn(char);
  }
}

export function getCachedCharData(char: string): CharData | undefined {
  return cache.get(char);
}

export function loadCharData(char: string): Promise<CharData> {
  const hit = cache.get(char);
  if (hit) return Promise.resolve(hit);
  const inFlight = pending.get(char);
  if (inFlight) return inFlight;

  const request = fetchCharData(char)
    .then((data) => {
      cache.set(char, data);
      pending.delete(char);
      return data;
    })
    .catch((err) => {
      pending.delete(char);
      throw err;
    });

  pending.set(char, request);
  return request;
}

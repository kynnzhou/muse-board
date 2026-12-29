type Size = { width: number; height: number };

// Dimensions are layout hints. An evicted hint can be recovered on the next load.
export function rememberSize(cache: Map<string, Size>, key: string, size: Size) {
  cache.delete(key);
  cache.set(key, size);
  if (cache.size > 512) cache.delete(cache.keys().next().value!);
}

// Multiple DOM elements can await the same IPC payload. Only the first waiter
// should allocate a URL, otherwise the overwritten URL can never be revoked.
export async function loadMediaUrl(
  key: string,
  cache: Map<string, string>,
  read: (key: string) => Promise<{ dataBase64: string; mimeType?: string | null }>,
  store: (key: string, url: string) => void,
  decode: (data: string) => Uint8Array<ArrayBuffer>,
) {
  const cached = cache.get(key);
  if (cached) { store(key, cached); return cached; }
  const payload = await read(key);
  const existing = cache.get(key);
  if (existing) return existing;
  const blob = new Blob([decode(payload.dataBase64)], { type: payload.mimeType || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  store(key, url);
  return url;
}

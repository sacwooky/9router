const LOCAL_SERVED_PREFIXES = new Set(["local4", "local36", "localds"]);
const LOCAL_PROBE_TTL_MS = 4000;
const localProbes = new Map();

export function isLocalServedPrefix(prefix) {
  return LOCAL_SERVED_PREFIXES.has(prefix);
}

export function getLocalModelProbe(connection, fetchCompatibleModelIds) {
  const now = performance.now();
  for (const [id, entry] of localProbes) {
    if (entry.expiresAt <= now) localProbes.delete(id);
  }
  const cached = localProbes.get(connection.id);
  const baseUrl = connection.providerSpecificData?.baseUrl;
  if (cached && cached.baseUrl === baseUrl && cached.apiKey === connection.apiKey &&
    cached.provider === connection.provider) {
    return cached.result;
  }

  const entry = {
    baseUrl, apiKey: connection.apiKey, provider: connection.provider, expiresAt: Infinity,
    result: fetchCompatibleModelIds(connection, { probe: true }).then((result) => {
      entry.expiresAt = performance.now() + LOCAL_PROBE_TTL_MS;
      return result;
    }),
  };
  localProbes.set(connection.id, entry);
  return entry.result;
}

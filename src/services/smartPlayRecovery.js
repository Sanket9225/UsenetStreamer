// Smart Play links point at a health-check session that lives in memory only.
// The link outlives it: the player keeps the link after a restart, after the
// session has expired, and for results whose list was served from the cache.
//
// This builds the stream list again, just as if the title had been opened. That
// normally starts a new session. When it does not (every result was already
// checked, or the health check does not apply), the best stream of the list is
// remembered as the target of the link.

const TARGET_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_TARGETS = 500;

/**
 * @param {object} deps
 * @param {(request: {type: string, id: string, profileName?: string}) => Promise<object[]>} deps.listStreams
 *   Builds the stream list of a title and starts its health check.
 * @param {(contentKey: string) => (object|null)} deps.getSession
 * @param {(encoded: string) => (object|null)} deps.decodeParams
 */
function createSmartPlayRecovery({ listStreams, getSession, decodeParams }) {
  const running = new Map(); // contentKey -> promise
  const targets = new Map(); // contentKey -> { params, usedAt }

  function findTarget(streams) {
    for (const stream of streams) {
      if (stream?.meta?.smartPlay || stream?.meta?.healthCheck?.status === 'blocked') continue;
      const encoded = /\/nzb\/stream\/([^/]+)\//.exec(stream?.url || '')?.[1];
      const params = encoded ? decodeParams(encoded) : null;
      if (params) return params;
    }
    return null;
  }

  function getTarget(contentKey) {
    const target = targets.get(contentKey);
    if (!target) return null;
    // Re-inserting keeps the map in order of use.
    targets.delete(contentKey);
    if (Date.now() - target.usedAt > TARGET_TTL_MS) return null;
    target.usedAt = Date.now();
    targets.set(contentKey, target);
    return target.params;
  }

  async function rebuild(contentKey, request) {
    const streams = await listStreams(request);
    if (getSession(contentKey)) return;
    const params = findTarget(streams);
    if (!params) return;
    targets.set(contentKey, { params, usedAt: Date.now() });
    if (targets.size > MAX_TARGETS) targets.delete(targets.keys().next().value);
  }

  return {
    getTarget,
    forgetTarget: (contentKey) => targets.delete(contentKey),
    // Targets picked with settings that have changed. A profile's keys end in its name.
    forgetTargets(profileName = null) {
      for (const contentKey of targets.keys()) {
        if (!profileName || contentKey.endsWith(`:${profileName}`)) targets.delete(contentKey);
      }
    },
    isRunning: (contentKey) => running.has(contentKey),

    // Players open a link several times at once: they all wait for one rebuild.
    recover(contentKey, request) {
      if (!running.has(contentKey)) {
        running.set(contentKey, rebuild(contentKey, request).finally(() => running.delete(contentKey)));
      }
      return running.get(contentKey);
    },
  };
}

module.exports = { createSmartPlayRecovery, TARGET_TTL_MS, MAX_TARGETS };

const nzbdavService = require('../services/nzbdav');
const { sanitizeErrorForClient } = require('../utils/helpers');
const { buildNzbdavMetas } = require('./buildNzbdavMeta');

module.exports = function createCatalogHandler(getConfig) {
  return async function catalogHandler(req, res) {
    const cfg = getConfig(req.profileName);
    if (cfg.profileUnknown) {
      res.status(404).json({ metas: [] });
      return;
    }
    const { STREAMING_MODE, NZBDAV_HISTORY_CATALOG_LIMIT, ADDON_BASE_URL } = cfg;

    // Stremio keeps asking for the catalog until the addon is installed again, and
    // shows an error for anything but a list.
    if (STREAMING_MODE === 'native' || NZBDAV_HISTORY_CATALOG_LIMIT <= 0) {
      res.json({ metas: [] });
      return;
    }

    const { type, id } = req.params;
    if (id !== 'nzbdav_completed') {
      res.status(404).json({ metas: [] });
      return;
    }

    try {
      nzbdavService.ensureNzbdavConfigured();
    } catch (error) {
      res.status(500).json({ metas: [], error: sanitizeErrorForClient(error) });
      return;
    }

    // The first page already holds everything up to the limit, so the next is empty.
    const extra = new URLSearchParams(req.params.extra || '');
    const skip = Math.max(0, parseInt(extra.get('skip') || req.query.skip || '0', 10) || 0);
    const limit = Math.min(200, NZBDAV_HISTORY_CATALOG_LIMIT);
    if (skip >= limit) {
      res.json({ metas: [] });
      return;
    }

    const categoryForType = nzbdavService.getNzbdavCategory(type);
    const historyMap = await nzbdavService.fetchCompletedNzbdavHistory([categoryForType], limit);
    const entries = Array.from(historyMap.values());

    const metas = await buildNzbdavMetas(entries.slice(skip, limit), type, ADDON_BASE_URL);

    res.json({ metas });
  };
};

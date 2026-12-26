// Where a search can go: each direct indexer, the indexers of Prowlarr or
// NZBHydra, and Easynews. A profile can name the ones it wants, so that a Spanish
// indexer is not asked for an English profile.
const { parseCommaList } = require('../utils/config');

const EASYNEWS = 'easynews';
const MANAGER = 'manager'; // all of its indexers
const MANAGER_PREFIX = 'manager:'; // one of them

/**
 * The choices for a profile.
 * @param {object} active - what is configured and switched on
 * @param {object[]} active.indexers - configs of the direct indexers
 * @param {string} active.managerName - "Prowlarr" or "NZBHydra", empty without one
 * @param {{id: string, name: string}[]} active.managerIndexers - empty when it does not answer
 * @param {boolean} active.easynews
 * @returns {{id: string, name: string}[]}
 */
function listSearchSources({ indexers, managerName, managerIndexers, easynews }) {
  const sources = indexers.map((config) => ({ id: config.dedupeKey, name: config.displayName }));
  if (managerName && managerIndexers.length === 0) sources.push({ id: MANAGER, name: managerName });
  managerIndexers.forEach(({ id, name }) => sources.push({ id: `${MANAGER_PREFIX}${id}`, name: `${name} (${managerName})` }));
  if (easynews) sources.push({ id: EASYNEWS, name: 'Easynews' });
  return sources.filter((source, index) => sources.findIndex(({ id }) => id === source.id) === index);
}

/**
 * @param {string|undefined} selection - comma-separated ids of a profile
 * @param {object} active
 * @param {object[]} active.indexers
 * @param {boolean} active.manager
 * @param {boolean} active.easynews
 * @returns {{indexers: object[], manager: boolean, managerIndexers: string[]|null, easynews: boolean}}
 *   Everything without a selection, and also when none of the selected ones is
 *   left, for example after an indexer was renamed. `managerIndexers` is null for all.
 */
function selectSearchSources(selection, { indexers, manager, easynews }) {
  const ids = parseCommaList(selection);
  const managerIndexers = ids.filter((id) => id.startsWith(MANAGER_PREFIX)).map((id) => id.slice(MANAGER_PREFIX.length));
  const selected = {
    indexers: indexers.filter((config) => ids.includes(config.dedupeKey)),
    manager: manager && (managerIndexers.length > 0 || ids.includes(MANAGER)),
    managerIndexers: ids.includes(MANAGER) ? null : managerIndexers,
    easynews: easynews && ids.includes(EASYNEWS),
  };
  if (selected.indexers.length > 0 || selected.manager || selected.easynews) return selected;
  return { indexers, manager, managerIndexers: null, easynews };
}

module.exports = { listSearchSources, selectSearchSources };

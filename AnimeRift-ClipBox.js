/* AnimeRift ClipBox provider adaptation (based on AnimeRift CloudStream source
 * and PlugX providers' getStreams(tmdbId, type, season, episode) contract.
 * Initial port; live API behavior still needs an in-app ClipBox test.
 */
const BASE = 'https://gateway.kindlewick.xyz/api/v5';
const TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
const APP_VERSION = '3.16.1';
const CLIENT_UA = 'Dart/3.13 (dart:io)';
const INSTALL_SOURCE = 'IS_INSTALLED_FROM_OTHER_SOURCE';
const DEVICE_OS_ID = 'U05.004';
const PLAYER_UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

function token(n) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < n; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}
function deviceTime() {
  const d = new Date();
  const iso = d.toISOString();
  return iso.replace(/Z$/, '').replace(/(\.\d{3})$/, '$1000');
}
function scopeFor(path) {
  if (path.includes('/auth/register/device')) return 'USER.AUTH.DEVICE.REGISTER';
  if (path.includes('/library/home_content')) return 'ANIME.LIBRARY.HOME_CONTENT';
  if (path.includes('/library/search')) return 'ANIME.LIBRARY.SEARCH';
  if (path.includes('/library/details/')) return 'ANIME.LIBRARY.DETAILS';
  if (path.includes('/library/episodes/')) return 'ANIME.LIBRARY.EPISODES.ALL';
  if (path.includes('/library/episode/sources')) return 'ANIME.LIBRARY.EPISODES.SOURCES.ALL';
  if (path.includes('/library/episode/source/can_play')) return 'ANIME.LIBRARY.EPISODES.SOURCES.CHECK_AVAILABILITY';
  if (path.includes('/library/episode/source/direct_link')) return 'ANIME.LIBRARY.EPISODES.SOURCES.DIRECT_LINK';
  return '';
}
function makeDevice() {
  const fid = token(22);
  return {
    fid,
    deviceId: fid + ':APA91b' + token(40),
    deviceInfo: JSON.stringify({
      androidVersion: '14', sdkInt: 34, isPhysicalDevice: true,
      supportedAbis: ['arm64-v8a', 'armeabi-v7a'], tags: 'release-keys',
      type: 'user', buildId: DEVICE_OS_ID, host: 'android-build', securityPatch: '2024-02-05'
    })
  };
}
function headers(url, dev) {
  return {
    'user-agent': CLIENT_UA,
    accept: 'application/json',
    'content-type': 'application/json; charset=UTF-8',
    authorization: 'Bearer null',
    'x-os': 'android',
    'x-platform': 'Mobile',
    'x-device-language': 'ar',
    'x-installation-source': INSTALL_SOURCE,
    'x-device-release-version': APP_VERSION,
    'x-device-os-id': DEVICE_OS_ID,
    'x-device-timezone': deviceTime(),
    'x-firebase-app-check': 'null',
    'x-firebase-id': dev.fid,
    'x-device-id': dev.deviceId,
    'x-scope': scopeFor(url)
  };
}
// AnimeRift gateway enforces request pacing. Reserve a serialized slot
// across all gateway calls so bursts of title-alias searches do not get 429s.
let gatewaySlotAt = 0;
async function paceGateway() {
  const slot = Math.max(Date.now(), gatewaySlotAt) + 1200;
  gatewaySlotAt = slot;
  const wait = slot - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
}
async function requestJson(url, method, body, dev) {
  await paceGateway();
  const request = async () => fetch(url, {
    method: method || 'GET',
    headers: headers(url, dev),
    body: method && method !== 'GET' ? JSON.stringify(body || {}) : undefined
  });
  let res = await request();
  if (res.status === 429) {
    const retryAfter = Number(res.headers && res.headers.get && res.headers.get('Retry-After')) || 3;
    await new Promise(resolve => setTimeout(resolve, Math.min(Math.max(retryAfter, 2), 20) * 1000));
    await paceGateway();
    res = await request();
  }
  const text = await res.text();
  if (!res.ok) throw new Error('AnimeRift API HTTP ' + res.status + ': ' + text.slice(0, 250));
  return text ? JSON.parse(text) : {};
}
async function registerDevice(dev) {
  await paceGateway();
  const url = BASE + '/auth/register/device?restore_session=1';
  const payload = {
    deviceId: dev.deviceId,
    current_app_version: APP_VERSION,
    device_os: 'android',
    device_environment: 'production',
    device_info: dev.deviceInfo,
    install_source: INSTALL_SOURCE,
    deviceOsId: DEVICE_OS_ID,
    firebaseInstallationId: dev.fid,
    apn_token: null,
    install_mode: 2
  };
  const res = await fetch(url, { method: 'POST', headers: headers(url, dev), body: JSON.stringify(payload) });
  if (!res.ok) throw new Error('AnimeRift device registration failed: HTTP ' + res.status);
}
async function tmdbDetails(id, type) {
  const isTv = type === 'series' || type === 'tv';
  const endpoint = 'https://api.themoviedb.org/3/' + (isTv ? 'tv' : 'movie') + '/' + encodeURIComponent(id) + '?api_key=' + TMDB_API_KEY;
  const res = await fetch(endpoint + '&language=ar');
  if (!res.ok) throw new Error('TMDB HTTP ' + res.status);
  const data = await res.json();
  let englishTitle = '';
  try {
    const enRes = await fetch(endpoint + '&language=en-US');
    if (enRes.ok) {
      const enData = await enRes.json();
      englishTitle = enData.name || enData.title || '';
    }
  } catch (_) {}
  return {
    id: String(id),
    type,
    title: data.name || data.title || '',
    originalTitle: data.original_name || data.original_title || '',
    englishTitle,
    year: Number((data.first_air_date || data.release_date || '').slice(0, 4)) || 0
  };
}
async function animeTitleAliases(tmdb) {
  // Resolve aliases generically from TMDB alternative titles and AniList.
  // No single-series hard-coded exception: all aliases feed the same matcher.
  const aliases = [];
  const tmdbType = tmdb.type === 'series' || tmdb.type === 'tv' ? 'tv' : 'movie';
  try {
    const url = 'https://api.themoviedb.org/3/' + tmdbType + '/' +
      encodeURIComponent(tmdb.id) + '/alternative_titles?api_key=' + TMDB_API_KEY;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      for (const row of (data.results || data.titles || [])) {
        const name = row.title || row.name;
        if (name) aliases.push(name);
      }
    }
  } catch (_) {}
  const searchTitles = [tmdb.englishTitle, tmdb.title, tmdb.originalTitle]
    .concat(aliases).filter((x, i, arr) => x && arr.indexOf(x) === i);
  const query = 'query ($search: String) { Media (search: $search, type: ANIME) { title { english romaji native } synonyms } }';
  for (const searchTitle of searchTitles.slice(0, 5)) {
    try {
      const res = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query, variables: { search: searchTitle } })
      });
      if (!res.ok) continue;
      const json = await res.json();
      const media = json && json.data && json.data.Media;
      if (!media) continue;
      aliases.push(media.title && media.title.english, media.title && media.title.romaji,
        media.title && media.title.native);
      if (Array.isArray(media.synonyms)) aliases.push(...media.synonyms);
    } catch (_) {}
  }
  return aliases.filter((x, i, arr) => x && arr.indexOf(x) === i);
}
function normalize(s) {
  return String(s || '').toLowerCase().replace(/[ًٌٍَُِّْـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
async function searchAnime(query, dev) {
  const url = BASE + '/library/search?page=0&sort_by=release_year&sort_direction=1&text_direction=jp';
  const json = await requestJson(url, 'POST', { query }, dev);
  return Array.isArray(json.items) ? json.items : [];
}
async function getAnimeMatch(tmdb, dev) {
  // Use multilingual aliases so titles like Witch Hat Atelier can match by
  // English, romaji, or native Japanese name in the AnimeRift catalogue.
  const aliases = await animeTitleAliases(tmdb);
  const titleVariants = [tmdb.englishTitle, tmdb.title, tmdb.originalTitle].concat(aliases);
  // Keep gateway search requests bounded and paced. Core title fields are
  // searched first; at most two extra catalogue aliases are used as fallbacks.
  const coreQueries = [tmdb.englishTitle, tmdb.title, tmdb.originalTitle]
    .filter((x, i, a) => x && a.indexOf(x) === i);
  const aliasQueries = aliases.filter(x => x && !coreQueries.includes(x));
  const queries = coreQueries.concat(aliasQueries.slice(0, 2));
  let candidates = [];
  const seenCandidateIds = new Set();
  for (const q of queries) {
    try {
      const found = await searchAnime(q, dev);
      for (const item of found) {
        const id = String(item && item._id || '');
        if (id && !seenCandidateIds.has(id)) {
          seenCandidateIds.add(id);
          candidates.push(item);
        }
      }
    } catch (_) {}
  }
  if (!candidates.length) return null;
  const wantedTitles = titleVariants.map(normalize).filter(Boolean);
  let best = null, bestScore = -1000;
  for (const item of candidates) {
    const translations = item.title_translations || {};
    const names = [item.title, translations.ar, translations.en, translations.jp,
      translations.romaji, item.original_title, item.english_title, item.romaji_title]
      .concat(Array.isArray(item.synonyms) ? item.synonyms : [])
      .map(normalize).filter(Boolean);
    let titleScore = 0;
    for (const wanted of wantedTitles) for (const name of names) {
      if (name === wanted) titleScore = Math.max(titleScore, 100);
      else if (wanted.length >= 5 && name.length >= 5 &&
        (name.includes(wanted) || wanted.includes(name))) titleScore = Math.max(titleScore, 65);
    }
    // Anime adaptation/sequel release years can differ; title identity stays dominant.
    let score = titleScore;
    const year = Number(item.release_year) || 0;
    if (tmdb.year && year) {
      const diff = Math.abs(year - tmdb.year);
      if (diff === 0) score += 12;
      else if (diff <= 2) score += 4;
      else if (titleScore < 100) score -= 12;
    }
    if (score > bestScore) { best = item; bestScore = score; }
  }
  // Reject ambiguous/weak matches rather than selecting an unrelated anime.
  return best && bestScore >= 65 ? best : null;
}
function qualityNumber(q, url) {
  const s = String(q || '') + ' ' + String(url || '');
  const m = s.match(/(4320|2160|1440|1080|720|576|540|480|360|240)/i);
  return m ? Number(m[1]) : 0;
}
function qualityEntries(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let value = item;
    let label = '';
    if (item && typeof item === 'object') {
      value = item.quality ?? item.resolution ?? item.height ?? item.value ?? item.label ?? item.name;
      label = item.label ?? item.name ?? item.quality ?? item.resolution ?? item.height ?? '';
    }
    if (value == null || value === '') continue;
    const key = String(value);
    const n = qualityNumber(label || key);
    const unique = n ? String(n) : key.toLowerCase();
    if (seen.has(unique)) continue;
    seen.add(unique);
    out.push({ value, label: String(label || value), number: n });
  }
  return out.sort((a, b) => b.number - a.number);
}
async function getStreams(tmdbId, type, season, episode) {
  try {
    if (!(type === 'series' || type === 'tv')) return [];
    if (episode == null || Number(episode) < 1) return [];
    const dev = makeDevice();
    await registerDevice(dev);
    const tmdb = await tmdbDetails(tmdbId, type);
    const anime = await getAnimeMatch(tmdb, dev);
    if (!anime || !anime._id) return [];
    const animeId = anime._id;
    const epUrl = BASE + '/library/episodes/' + encodeURIComponent(animeId) + '?sort_by_latest=1&with_arcs=true&with_favorites=true';
    const epJson = await requestJson(epUrl, 'GET', null, dev);
    const episodes = Array.isArray(epJson.items) ? epJson.items : [];
    const targetEp = episodes.find(e =>
      Number(e.episode_number ?? e.episodeNumber ?? e.number ?? e.ep_number) === Number(episode)
    );
    if (!targetEp || !targetEp._id) return [];

    const sourcesUrl = BASE + '/library/episode/sources';
    const sourcesJson = await requestJson(sourcesUrl, 'POST', {
      animeId, episodeId: targetEp._id, episode_number: Number(targetEp.episode_number || episode)
    }, dev);
    const sources = Array.isArray(sourcesJson.items) ? sourcesJson.items : [];
    // Experimental mode: include Arabic tracks (SUB/DUB) and preserve their identities.
    const preferred = sources.filter(s => {
      const sub = String(s.sub_title || '').toLowerCase();
      return sub.startsWith('ar_') || !sub;
    });
    const sorted = (preferred.length ? preferred : sources).sort((a, b) => {
      const priority = ['cr2', 'rift-streamer', 'streamtape'];
      const ai = priority.indexOf(a.provider || ''); const bi = priority.indexOf(b.provider || '');
      return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    });

    const streams = [];
    for (const src of sorted) {
      if (!src._id) continue;
      // Preserve every quality actually reported by AnimeRift; never fabricate resolutions.
      const available = qualityEntries(src.qualities);
      // Experimental mode: expose every quality AnimeRift reports for this source.
      const qualities = available.length ? available : [{ value: '', label: '', number: 0 }];
      try {
        for (const q of qualities) {
          try {
            // AnimeRift consumes the can_play session on the first direct_link call.
            // Request a fresh session for EACH quality, otherwise only the first
            // resolution (usually 1080p) resolves and the remaining qualities fail.
            const canUrl = BASE + '/library/episode/source/can_play';
            const can = await requestJson(canUrl, 'POST', {
              episodeId: targetEp._id, hostId: src._id, is_download: false, event_name: 'play_episode_unlocked'
            }, dev);
            const directUrl = BASE + '/library/episode/source/direct_link';
            const body = { id: src._id, with_internal_player: '1', sessionId: can.sessionId || '' };
            if (q.value !== '') body.quality = q.value;
            const direct = await requestJson(directUrl, 'POST', body, dev);
            let videoUrl = direct.videoUrl || '';
            let videoHeaders = Object.assign({ 'User-Agent': PLAYER_UA }, direct.http_headers || {});
            if (!videoUrl && direct.ticket_response === true && direct.fileId && direct.ticket) {
              const wait = Math.max(0, Number(direct.wait_time || 5)) * 1000 + 500;
              await new Promise(resolve => setTimeout(resolve, Math.min(wait, 15000)));
              const tapeUrl = 'https://api.streamtape.com/file/dl?file=' + encodeURIComponent(direct.fileId) + '&ticket=' + encodeURIComponent(direct.ticket);
              const tapeRes = await fetch(tapeUrl, { headers: { 'User-Agent': CLIENT_UA, Accept: 'application/json' } });
              const tape = await tapeRes.json();
              videoUrl = tape && tape.result && tape.result.url || '';
              videoHeaders = { 'User-Agent': PLAYER_UA, Accept: '*/*' };
            }
            if (!videoUrl) continue;
            const quality = q.number || qualityNumber(q.label, videoUrl);
            const server = src.server_name || 'AnimeRift';
            const subtitle = src.sub_title || 'AR';
            streams.push({
              name: 'AnimeRift ' + (tmdb.title || anime.title || 'Anime') + (tmdb.year ? ' ' + tmdb.year : ''),
              title: server + ' [' + subtitle + ']' + (q.label ? ' • ' + q.label : (quality ? ' • ' + quality + 'p' : '')),
              url: videoUrl,
              quality: quality || undefined,
              language: 'Arabic',
              headers: videoHeaders,
              behaviorHints: { bingeGroup: 'animerift-' + (src.provider || server) }
            });
          } catch (e) { /* keep trying other quality entries */ }
        }
      } catch (e) { /* keep trying other hosts */ }
    }
    return streams;
  } catch (e) {
    console.log('[AnimeRift] ' + (e && e.message ? e.message : String(e)));
    return [];
  }
}

if (typeof module !== 'undefined' && module.exports) module.exports = { getStreams };
else global.getStreams = getStreams;
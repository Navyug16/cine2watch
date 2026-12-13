import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { FRANCHISES } from '../data/franchises.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const GENRE_SYNONYMS = {
  'Sci-Fi': ['Sci-Fi', 'Science Fiction'],
  'SciFi': ['Sci-Fi', 'Science Fiction'],
  'Science Fiction': ['Sci-Fi', 'Science Fiction'],
  'History': ['History', 'Biography'],
  'Music': ['Music', 'Musical']
};

const INDUSTRY_LANGUAGES = {
  hollywood: ['en'],
  north_america: ['en'],
  european: ['es', 'fr', 'de', 'it', 'da', 'sv', 'no', 'pl', 'nl'],
  anime: ['ja'],
  japanese_live: ['ja'],
  korean: ['ko'],
  indian_south: ['te', 'ta', 'ml', 'kn'],
  south_indian: ['te', 'ta', 'ml', 'kn'],
  bollywood: ['hi'],
  latin_american: ['es', 'pt']
};

const SQLITE_SELECT =
  'm.id, m.imdb_id, m.title, m.original_title, m.media_type, m.year, m.original_language, m.genres, m.rating, m.votes, m.runtime_minutes, m.director, m."cast" AS cast_members, m.poster_path, m.overview';

let cachedDb = null;
let cachedDbMissing = false;
let cachedEnrichment = null;

function getGenreTerms(genre) {
  if (!genre) return [];
  const trimmed = genre.trim();
  return GENRE_SYNONYMS[trimmed] || [trimmed];
}

export function getSqliteDb() {
  if (cachedDb) return cachedDb;
  if (cachedDbMissing) return null;

  const candidates = [
    path.resolve(__dirname, '../../movies_master.db'),
    path.resolve(process.cwd(), 'movies_master.db'),
    path.resolve(__dirname, '../movies.db'),
    path.resolve(process.cwd(), 'backend/movies.db'),
    path.resolve(process.cwd(), 'movies.db')
  ];

  const found = candidates.find(p => fs.existsSync(p));
  if (!found) {
    cachedDbMissing = true;
    return null;
  }

  cachedDb = new Database(found, { fileMustExist: true, readonly: true });
  try {
    cachedDb.pragma('synchronous = NORMAL');
  } catch {
    // Ignore pragma notice on readonly DBs
  }
  console.log(`[SQLiteFallback] Connected to local cinema database: ${found}`);
  return cachedDb;
}

function getEnrichmentIndex() {
  if (cachedEnrichment) return cachedEnrichment;

  const byImdbId = new Map();
  const byTitleYear = new Map();

  const register = (entry) => {
    if (!entry || !entry.title) return;
    if (entry.imdb_id) byImdbId.set(String(entry.imdb_id), entry);
    const key = `${String(entry.title).trim().toLowerCase()}|${entry.year || ''}`;
    if (!byTitleYear.has(key)) byTitleYear.set(key, entry);
  };

  try {
    const genreJsonCandidates = [
      path.resolve(__dirname, '../../frontend/src/data/genreTopTitles.json'),
      path.resolve(process.cwd(), 'frontend/src/data/genreTopTitles.json')
    ];
    const genrePath = genreJsonCandidates.find(p => fs.existsSync(p));
    if (genrePath) {
      const parsed = JSON.parse(fs.readFileSync(genrePath, 'utf8'));
      for (const list of Object.values(parsed)) {
        if (Array.isArray(list)) {
          for (const item of list) register(item);
        }
      }
    }
  } catch (err) {
    console.warn('[SQLiteFallback] Failed to index genreTopTitles.json:', err.message);
  }

  try {
    for (const franchise of FRANCHISES || []) {
      for (const item of franchise.timeline || []) {
        register({
          title: item.title,
          year: item.year,
          poster_url: item.poster_url,
          overview: item.desc,
          media_type: item.media_type === 'series' ? 'tvSeries' : 'movie'
        });
      }
    }
  } catch (err) {
    console.warn('[SQLiteFallback] Failed to index franchises:', err.message);
  }

  cachedEnrichment = { byImdbId, byTitleYear };
  return cachedEnrichment;
}

function enrichRow(row) {
  if (!row) return row;
  if (row.poster_path && row.overview) return row;

  const { byImdbId, byTitleYear } = getEnrichmentIndex();
  const match =
    (row.imdb_id && byImdbId.get(String(row.imdb_id))) ||
    byTitleYear.get(`${String(row.title || '').trim().toLowerCase()}|${row.year || ''}`);

  if (!match) return row;
  return {
    ...row,
    poster_path: row.poster_path || match.poster_url || null,
    overview: row.overview || match.overview || null,
    original_language: row.original_language || match.original_language || null,
    director: row.director || match.director || null
  };
}

function buildGenreCondition(genres, genreMatchMode, params) {
  const validGenres = (genres || []).map(g => (g || '').trim()).filter(Boolean);
  if (validGenres.length === 0) return '';

  if (genreMatchMode === 'any') {
    const terms = [...new Set(validGenres.flatMap(getGenreTerms))];
    const placeholders = terms.map(() => '?').join(',');
    params.push(...terms);
    return `AND EXISTS (SELECT 1 FROM movie_genres mg WHERE mg.movie_id = m.id AND mg.genre IN (${placeholders}))`;
  }

  const clauses = validGenres.map((genre) => {
    const terms = getGenreTerms(genre);
    const placeholders = terms.map(() => '?').join(',');
    params.push(...terms);
    return `EXISTS (SELECT 1 FROM movie_genres mg WHERE mg.movie_id = m.id AND mg.genre IN (${placeholders}))`;
  });
  return `AND ${clauses.join(' AND ')}`;
}

function runSqliteRecommendationTier(db, {
  industry,
  media_type,
  startYear,
  endYear,
  genres,
  genreMatchMode = 'all',
  excludeIds = [],
  ignoreYear = false,
  requireMediaMeta = true,
  allowJapaneseLiveAction = false,
  allowNullSeriesLang = false,
  limit = 80
}) {
  const params = [];
  const isSeries = media_type === 'tvSeries' || media_type === 'series';

  let sql = `SELECT ${SQLITE_SELECT} FROM movies m WHERE `;
  if (isSeries) {
    sql += `m.media_type IN ('tvSeries', 'tvMiniSeries', 'web_series', 'series') `;
  } else {
    sql += `m.media_type = 'movie' `;
  }

  if (requireMediaMeta && !isSeries) {
    sql += `AND m.poster_path IS NOT NULL AND m.overview IS NOT NULL `;
  } else if (requireMediaMeta && isSeries) {
    // Allow series rows if poster_path exists OR fall back cleanly in later tiers
    sql += `AND m.poster_path IS NOT NULL AND m.overview IS NOT NULL `;
  }

  if (!ignoreYear) {
    sql += `AND m.year >= ? AND m.year <= ? `;
    params.push(startYear, endYear);
  }

  const ind = (industry || 'all').toLowerCase();
  const langs = INDUSTRY_LANGUAGES[ind];
  if (langs && langs.length > 0) {
    const placeholders = langs.map(() => '?').join(',');
    if (allowNullSeriesLang && isSeries) {
      sql += `AND (m.original_language IN (${placeholders}) OR m.original_language IS NULL) `;
    } else {
      sql += `AND m.original_language IN (${placeholders}) `;
    }
    params.push(...langs);
  }

  if (ind === 'anime' && !allowJapaneseLiveAction) {
    sql += `AND EXISTS (SELECT 1 FROM movie_genres mg_a WHERE mg_a.movie_id = m.id AND mg_a.genre = 'Animation') `;
  } else if (ind === 'japanese_live') {
    sql += `AND NOT EXISTS (SELECT 1 FROM movie_genres mg_a WHERE mg_a.movie_id = m.id AND mg_a.genre = 'Animation') `;
  }

  sql += `${buildGenreCondition(genres, genreMatchMode, params)} `;

  if (excludeIds.length > 0) {
    const cleanExclude = excludeIds
      .map(id => String(id).replace(/[^a-zA-Z0-9_-]/g, ''))
      .filter(Boolean)
      .slice(0, 50);
    if (cleanExclude.length > 0) {
      const placeholders = cleanExclude.map(() => '?').join(',');
      sql += `AND m.id NOT IN (${placeholders}) `;
      params.push(...cleanExclude);
    }
  }

  sql += `ORDER BY COALESCE(m.votes, 0) DESC LIMIT ?`;
  params.push(limit);

  return db.prepare(sql).all(...params).map(enrichRow);
}

function scoreSqliteRow(row, { genres, startYear, endYear, industry }) {
  const rowGenresLower = String(row.genres || '').toLowerCase();
  let matchedGenres = 0;
  for (const g of genres || []) {
    const terms = getGenreTerms(g);
    if (terms.some(t => rowGenresLower.includes(t.toLowerCase()))) {
      matchedGenres += 1;
    }
  }

  const rowYear = Number(row.year) || 0;
  const inEra = rowYear >= startYear && rowYear <= endYear ? 1 : 0;
  const ind = (industry || 'all').toLowerCase();
  const expectedLangs = INDUSTRY_LANGUAGES[ind] || [];
  const exactLang =
    expectedLangs.length === 0 || expectedLangs.includes((row.original_language || '').toLowerCase()) ? 1 : 0;
  const hasRichMeta = row.poster_path && row.overview ? 1 : 0;
  const popularityScore = (Number(row.votes) || 0) * 0.7 + (Number(row.rating) || 0) * 1000;

  return (
    matchedGenres * 10000000 +
    exactLang * 3000000 +
    inEra * 2000000 +
    hasRichMeta * 500000 +
    popularityScore
  );
}

export function sqliteGetRecommendations(
  {
    industry = 'all',
    media_type = 'movie',
    start_year = 1975,
    end_year = 2026,
    genres = [],
    exclude_ids = [],
    ignore_year = false
  },
  formatMediaItem
) {
  const db = getSqliteDb();
  if (!db) return [];

  const sYear = parseInt(start_year, 10) || 1975;
  const eYear = parseInt(end_year, 10) || 2026;
  const isAnime = (industry || '').toLowerCase() === 'anime';
  const isSeries = media_type === 'tvSeries' || media_type === 'series';

  const seenIds = new Set();
  const collected = [];
  const mergeRows = (rows) => {
    for (const row of rows) {
      const key = String(row.id);
      if (!seenIds.has(key)) {
        seenIds.add(key);
        collected.push(row);
      }
    }
  };

  // Tier 1: Exact 4-question match
  mergeRows(
    runSqliteRecommendationTier(db, {
      industry,
      media_type,
      startYear: sYear,
      endYear: eYear,
      genres,
      genreMatchMode: 'all',
      excludeIds: exclude_ids,
      ignoreYear: ignore_year,
      requireMediaMeta: !isSeries,
      allowNullSeriesLang: isSeries
    })
  );

  // Tier 2: Drop exclude_ids if seen history filtered everything
  if (collected.length < 6 && exclude_ids.length > 0) {
    mergeRows(
      runSqliteRecommendationTier(db, {
        industry,
        media_type,
        startYear: sYear,
        endYear: eYear,
        genres,
        genreMatchMode: 'all',
        excludeIds: [],
        ignoreYear: ignore_year,
        requireMediaMeta: !isSeries,
        allowNullSeriesLang: isSeries
      })
    );
  }

  // Tier 3: Match EITHER genre within same Industry + Format + Era
  if (collected.length < 6) {
    mergeRows(
      runSqliteRecommendationTier(db, {
        industry,
        media_type,
        startYear: sYear,
        endYear: eYear,
        genres,
        genreMatchMode: 'any',
        excludeIds: [],
        ignoreYear: ignore_year,
        requireMediaMeta: !isSeries,
        allowJapaneseLiveAction: isAnime,
        allowNullSeriesLang: isSeries
      })
    );
  }

  // Tier 4: Expand Era while keeping Industry + Format + Genres
  if (collected.length < 6 && !ignore_year) {
    mergeRows(
      runSqliteRecommendationTier(db, {
        industry,
        media_type,
        startYear: sYear,
        endYear: eYear,
        genres,
        genreMatchMode: 'all',
        excludeIds: [],
        ignoreYear: true,
        requireMediaMeta: !isSeries,
        allowJapaneseLiveAction: isAnime,
        allowNullSeriesLang: isSeries
      })
    );

    if (collected.length < 6) {
      mergeRows(
        runSqliteRecommendationTier(db, {
          industry,
          media_type,
          startYear: sYear,
          endYear: eYear,
          genres,
          genreMatchMode: 'any',
          excludeIds: [],
          ignoreYear: true,
          requireMediaMeta: !isSeries,
          allowJapaneseLiveAction: isAnime,
          allowNullSeriesLang: isSeries
        })
      );
    }
  }

  // Tier 5: Relax poster/overview requirement or industry as final safety net
  if (collected.length === 0) {
    mergeRows(
      runSqliteRecommendationTier(db, {
        industry,
        media_type,
        startYear: sYear,
        endYear: eYear,
        genres,
        genreMatchMode: 'any',
        excludeIds: [],
        ignoreYear: true,
        requireMediaMeta: false,
        allowJapaneseLiveAction: isAnime,
        allowNullSeriesLang: isSeries
      })
    );
  }

  if (collected.length === 0 && (industry || 'all').toLowerCase() !== 'all') {
    mergeRows(
      runSqliteRecommendationTier(db, {
        industry: 'all',
        media_type,
        startYear: sYear,
        endYear: eYear,
        genres,
        genreMatchMode: 'all',
        excludeIds: [],
        ignoreYear: true,
        requireMediaMeta: false
      })
    );
  }

  if (collected.length === 0) return [];

  const sorted = [...collected].sort(
    (a, b) =>
      scoreSqliteRow(b, { genres, startYear: sYear, endYear: eYear, industry }) -
      scoreSqliteRow(a, { genres, startYear: sYear, endYear: eYear, industry })
  );

  return sorted.slice(0, 18).map(row => formatMediaItem(row));
}

export function sqliteGetRandomDoubleFeature({ mood = 'all', industry = 'all', exclude_ids = [] }, formatMediaItem) {
  const db = getSqliteDb();
  if (!db) return null;

  const ind = (industry || 'all').toLowerCase();
  const langs = INDUSTRY_LANGUAGES[ind];

  const pickRandom = (isSeries) => {
    const params = [];
    let sql = `SELECT ${SQLITE_SELECT} FROM movies m WHERE `;
    sql += isSeries
      ? `m.media_type IN ('tvSeries', 'tvMiniSeries', 'web_series', 'series') AND COALESCE(m.rating, 0) >= 6.8 AND COALESCE(m.votes, 0) >= 500 `
      : `m.media_type = 'movie' AND COALESCE(m.rating, 0) >= 7.0 AND COALESCE(m.votes, 0) >= 1000 AND m.poster_path IS NOT NULL AND m.overview IS NOT NULL `;

    if (!isSeries && langs && langs.length > 0) {
      sql += `AND m.original_language IN (${langs.map(() => '?').join(',')}) `;
      params.push(...langs);
    }
    if (ind === 'anime') {
      sql += `AND EXISTS (SELECT 1 FROM movie_genres mg WHERE mg.movie_id = m.id AND mg.genre = 'Animation') `;
    }
    if (mood && mood !== 'all') {
      const mCap = mood.charAt(0).toUpperCase() + mood.slice(1).toLowerCase();
      sql += `AND EXISTS (SELECT 1 FROM movie_genres mg2 WHERE mg2.movie_id = m.id AND mg2.genre = ?) `;
      params.push(mCap);
    }
    if (exclude_ids.length > 0) {
      const cleanExclude = exclude_ids.map(id => String(id)).slice(0, 50);
      sql += `AND m.id NOT IN (${cleanExclude.map(() => '?').join(',')}) `;
      params.push(...cleanExclude);
    }
    sql += `ORDER BY COALESCE(m.votes, 0) DESC LIMIT 60`;

    const rows = db.prepare(sql).all(...params).map(enrichRow);
    if (rows.length === 0) return null;
    return rows[Math.floor(Math.random() * rows.length)];
  };

  const selectedMovie = pickRandom(false);
  const selectedSeries = pickRandom(true);

  return {
    selectedMovie: selectedMovie ? formatMediaItem(selectedMovie, `${ind.toUpperCase()} FEATURE PICK`) : null,
    selectedSeries: selectedSeries ? formatMediaItem(selectedSeries, `${ind.toUpperCase()} PRESTIGE SERIES`) : null
  };
}

export function sqliteGetSimilarTitles({ id = null, title = '', genres = [], director = null, original_language = null, year = null }, formatMediaItem) {
  const db = getSqliteDb();
  if (!db) return [];

  const genreList = Array.isArray(genres)
    ? genres
    : (typeof genres === 'string' ? genres.split(',').map(g => g.trim()).filter(Boolean) : []);

  const priorityGenres = ['Sci-Fi', 'Science Fiction', 'Animation', 'Horror', 'Mystery', 'Crime', 'Fantasy', 'Action', 'Comedy', 'Drama'];
  const chosen = priorityGenres.find(pg => genreList.some(g => g.toLowerCase() === pg.toLowerCase())) || genreList[0];
  const terms = chosen ? getGenreTerms(chosen) : [];

  const params = [];
  let sql = `SELECT ${SQLITE_SELECT} FROM movies m WHERE m.poster_path IS NOT NULL AND m.overview IS NOT NULL AND COALESCE(m.votes, 0) >= 1000 `;

  if (id) {
    sql += `AND m.id != ? `;
    params.push(String(id));
  }
  if (title) {
    sql += `AND m.title != ? `;
    params.push(title);
  }
  if (terms.length > 0) {
    sql += `AND EXISTS (SELECT 1 FROM movie_genres mg WHERE mg.movie_id = m.id AND mg.genre IN (${terms.map(() => '?').join(',')})) `;
    params.push(...terms);
  }
  if (year && Number(year) >= 1990) {
    sql += `AND m.year >= 1985 `;
  }
  if (original_language && original_language !== 'en') {
    sql += `AND m.original_language = ? `;
    params.push(original_language);
  }

  sql += `ORDER BY COALESCE(m.votes, 0) DESC LIMIT 60`;

  const rows = db.prepare(sql).all(...params).map(enrichRow);
  const sorted = rows.sort((a, b) => {
    const aGenres = typeof a.genres === 'string' ? a.genres.split(',').map(g => g.trim()) : [];
    const bGenres = typeof b.genres === 'string' ? b.genres.split(',').map(g => g.trim()) : [];
    const aOverlap = aGenres.filter(g => genreList.includes(g)).length;
    const bOverlap = bGenres.filter(g => genreList.includes(g)).length;
    const aDir = director && a.director && a.director.toLowerCase() === director.toLowerCase() ? 500000 : 0;
    const bDir = director && b.director && b.director.toLowerCase() === director.toLowerCase() ? 500000 : 0;
    const scoreA = aOverlap * 100000 + aDir + (Number(a.votes) || 0) + (Number(a.rating) || 0) * 1000;
    const scoreB = bOverlap * 100000 + bDir + (Number(b.votes) || 0) + (Number(b.rating) || 0) * 1000;
    return scoreB - scoreA;
  });

  return sorted.slice(0, 10).map(r => formatMediaItem(r, 'SIMILAR VIBE'));
}

export function sqliteSearchMovies({ query }, formatMediaItem) {
  const db = getSqliteDb();
  if (!db) return { mode: 'direct', results: [] };

  const clean = (query || '').trim();
  if (!clean) return { mode: 'empty', results: [] };

  const lower = clean.toLowerCase();
  const isLikeQuery =
    lower.startsWith('movies like ') ||
    lower.startsWith('movie like ') ||
    lower.startsWith('shows like ') ||
    lower.startsWith('series like ') ||
    lower.startsWith('like ');

  if (isLikeQuery) {
    const targetTitle = clean.replace(/^(movies like|movie like|shows like|series like|like)\s+/i, '').trim();
    const refRows = db
      .prepare(`SELECT ${SQLITE_SELECT} FROM movies m WHERE m.title LIKE ? ORDER BY COALESCE(m.votes, 0) DESC LIMIT 10`)
      .all(`%${targetTitle}%`);

    const ref = refRows.sort((a, b) => {
      const aExact = a.title.toLowerCase() === targetTitle.toLowerCase() ? 100000000 : 0;
      const bExact = b.title.toLowerCase() === targetTitle.toLowerCase() ? 100000000 : 0;
      return (bExact + (Number(b.votes) || 0)) - (aExact + (Number(a.votes) || 0));
    })[0];

    if (ref) {
      const enrichedRef = enrichRow(ref);
      const refGenres = typeof enrichedRef.genres === 'string' ? enrichedRef.genres.split(',').map(g => g.trim()) : [];
      const similar = sqliteGetSimilarTitles(
        {
          id: enrichedRef.id,
          title: enrichedRef.title,
          genres: refGenres,
          director: enrichedRef.director,
          original_language: enrichedRef.original_language,
          year: enrichedRef.year
        },
        formatMediaItem
      );

      return {
        mode: 'similar_to',
        reference: formatMediaItem(enrichedRef, 'REFERENCE TITLE'),
        results: similar
      };
    }
  }

  const altClean = clean.includes('&') ? clean.replace(/&/g, 'and') : clean.replace(/\band\b/gi, '&');
  const rows = db
    .prepare(
      `SELECT ${SQLITE_SELECT} FROM movies m WHERE m.title LIKE ? OR m.original_title LIKE ? OR m.title LIKE ? ORDER BY COALESCE(m.votes, 0) DESC LIMIT 50`
    )
    .all(`%${clean}%`, `%${clean}%`, `%${altClean}%`)
    .map(enrichRow);

  const qNorm = clean.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9 ]/g, '').trim();
  const qWords = qNorm.split(/\s+/).filter(Boolean);

  const scored = rows.map(item => {
    const tClean = (item.title || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9 ]/g, '').trim();
    const otClean = (item.original_title || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9 ]/g, '').trim();

    let relevance = 0;
    if (tClean === qNorm || otClean === qNorm || tClean === 'the ' + qNorm || otClean === 'the ' + qNorm) {
      relevance += 10000000;
    } else if (tClean.startsWith(qNorm) || tClean.startsWith('the ' + qNorm) || otClean.startsWith(qNorm)) {
      relevance += 5000000;
    } else if (qWords.every(w => tClean.includes(w) || otClean.includes(w))) {
      relevance += 2000000;
    } else if (tClean.includes(qNorm) || otClean.includes(qNorm)) {
      relevance += 1000000;
    }
    relevance += Math.min(Number(item.votes) || 0, 3000000);
    return { item, relevance };
  });

  scored.sort((a, b) => b.relevance - a.relevance);

  return {
    mode: 'direct',
    results: scored.slice(0, 18).map(s => formatMediaItem(s.item))
  };
}

import { env } from '@/config/environment';
import { HOM_MEDAL_DEFAULT, HOM_MEDAL_PLACES, HOM_MEDAL_SHARES } from '@/config/leaderboard';
import {
    listFinalSeasonIds,
    loadAllStoredLeaderboards,
    loadStoredLeaderboard,
    storeLeaderboard,
} from '@/services/leaderboardStore';
import { fetchLeaderboard } from '@/services/ninjakiwi';
import { nameTimelineOf } from '@/services/codeBook';
import { getLiveSeason, getSeasons, type SeasonInfo } from '@/services/seasons';
import type { LeaderboardPlayer, LeaderboardPlayerEncoded } from '@/types/leaderboard';
import type { NkUserId } from '@/types/ninjakiwi';
import { encodePlayer } from '@/utils/encode';
import { extractUserId, type Priority } from '@/utils/helpers';
import { logger } from '@/utils/logger';
import { isOldName, latestSpellings } from '@/utils/players';
import { scheduleEvery } from '@/utils/scheduler';

interface LeaderboardEntry {
    players: LeaderboardPlayer[];
    encoded: LeaderboardPlayerEncoded[];
    updatedAt: Date;
    final: boolean;
}

const cache = new Map<number, LeaderboardEntry>();
const inFlight = new Map<number, Promise<void>>();

/**
 * seasonId → userId → rank (1-based), score and the name they had then; every season we have,
 * for rank and name history.
 */
const seasonRanks = new Map<
    number,
    Map<NkUserId, { rank: number; score: number; name: string }>
>();

/**
 * The players without repeats, first entry kept: NK's pages can shift while we read them, so a
 * player can show up on two pages (and would break the client's lists, keyed by id).
 */
function withoutRepeats(seasonId: number, players: LeaderboardPlayer[]) {
    const seen = new Set<NkUserId>();
    const kept = players.filter((player) => {
        const userId = extractUserId(player.profile);
        if (seen.has(userId)) return false;
        seen.add(userId);
        return true;
    });
    if (kept.length < players.length) {
        const repeats = players.length - kept.length;
        logger.warn(`Leaderboard of season ${seasonId}: ${repeats} repeated players left out`);
    }
    return kept;
}

function remember(seasonId: number, all: LeaderboardPlayer[], updatedAt: Date, final: boolean) {
    const players = withoutRepeats(seasonId, all);
    cache.set(seasonId, {
        players,
        encoded: players.map((player) => encodePlayer(player)),
        updatedAt,
        final,
    });
    indexRanks(seasonId, players);
}

function indexRanks(seasonId: number, players: LeaderboardPlayer[]) {
    seasonRanks.set(
        seasonId,
        new Map(
            players.map((p, i) => [
                extractUserId(p.profile),
                { rank: i + 1, score: p.score, name: p.displayName },
            ]),
        ),
    );
}

export const getLeaderboardSize = (seasonId: number) => seasonRanks.get(seasonId)?.size ?? null;

/** NK's name of the medal a Hall of Masters rank earns (size unknown: no share medals). */
export function homMedal(rank: number, size: number | null) {
    const place = HOM_MEDAL_PLACES.find(([to]) => rank <= to);
    if (place) return place[1];
    const share = size ? HOM_MEDAL_SHARES.find(([pct]) => rank <= (size * pct) / 100) : undefined;
    return share ? share[1] : HOM_MEDAL_DEFAULT;
}

/** Players ranked `from`–`to` (inclusive) in a season, or null when that leaderboard isn't loaded. */
export function getRankRange(seasonId: number, from: number, to: number) {
    const ranks = seasonRanks.get(seasonId);
    if (!ranks) return null;
    const players: { userId: NkUserId; rank: number }[] = [];
    for (const [userId, { rank }] of ranks) {
        if (rank >= from && rank <= to) players.push({ userId, rank });
    }
    return players.sort((a, b) => a.rank - b.rank);
}

export const getSeasonRank = (seasonId: number, userId: NkUserId) =>
    seasonRanks.get(seasonId)?.get(userId)?.rank ?? null;
export const getSeasonScore = (seasonId: number, userId: NkUserId) =>
    seasonRanks.get(seasonId)?.get(userId)?.score ?? null;

export function getRankHistory(userId: NkUserId) {
    const live = getLiveSeason();
    const seasons = getSeasons();
    const history: {
        seasonId: number;
        name: string;
        rank: number;
        score: number;
        final: boolean;
    }[] = [];
    for (const [seasonId, ranks] of seasonRanks) {
        const entry = ranks.get(userId);
        if (!entry) continue;
        const season = seasons.find((s) => s.seasonId === seasonId);
        history.push({
            seasonId,
            name: season?.name ?? `Season ${seasonId + 1}`,
            rank: entry.rank,
            score: entry.score,
            final: seasonId !== live?.seasonId,
        });
    }
    history.sort((a, b) => b.seasonId - a.seasonId);
    const finished = history.filter((h) => h.final);
    const best = finished.reduce<(typeof history)[number] | null>(
        (top, h) => (!top || h.rank < top.rank ? h : top),
        null,
    );
    return { current: history.find((h) => !h.final) ?? null, best, seasons: history };
}

/**
 * Indexes of the longest run of `seasons` (undefined = undated, skipped) that never goes back
 * in time: the dated names that agree with the order they were recorded in.
 */
function inOrderIndexes(seasons: (number | undefined)[]): Set<number> {
    const dated = seasons.flatMap((s, i) => (s === undefined ? [] : [{ i, s }]));
    const length = dated.map(() => 1);
    const previous = dated.map(() => -1);
    for (let b = 0; b < dated.length; b++) {
        for (let a = 0; a < b; a++) {
            if (dated[a]!.s <= dated[b]!.s && length[a]! + 1 > length[b]!) {
                length[b] = length[a]! + 1;
                previous[b] = a;
            }
        }
    }
    const kept = new Set<number>();
    let at = length.indexOf(Math.max(0, ...length));
    while (at !== -1) {
        kept.add(dated[at]!.i);
        at = previous[at]!;
    }
    return kept;
}

/**
 * The player's old names, oldest first. `o` is in the order names were recorded, which is
 * right for the ones we watched live, but an import of old seasons appends its names at the
 * end (rename: false). So the dated names that agree with that order stay as they are, names
 * on no leaderboard keep their place among them, and the dated names that don't agree (or
 * aren't in the code book) are moved after the last dated name of an earlier or same season.
 */
function orderNames(recorded: string[], latestOf: (name: string) => number | undefined) {
    const kept = inOrderIndexes(recorded.map(latestOf));
    const order = recorded.filter((name, i) => latestOf(name) === undefined || kept.has(i));
    const moved = recorded.filter((name, i) => latestOf(name) !== undefined && !kept.has(i));
    for (const name of moved.sort((a, b) => latestOf(a)! - latestOf(b)!)) {
        const latest = latestOf(name)!;
        let after = -1;
        order.forEach((other, i) => {
            const season = latestOf(other);
            if (season !== undefined && season <= latest) after = i;
        });
        order.splice(after + 1, 0, name);
    }
    return order;
}

/**
 * The names a player went by other than `currentName`, newest first: the code book's order,
 * fixed by the leaderboards (orderNames), the only data that keeps the name a player had at
 * the time.
 */
export function getNameHistory(userId: NkUserId, currentName: string): string[] {
    const latestSeason = new Map<string, number>();
    for (const [seasonId, ranks] of seasonRanks) {
        const name = ranks.get(userId)?.name;
        if (name) latestSeason.set(name, Math.max(seasonId, latestSeason.get(name) ?? -1));
    }

    const isOld = (name: string) => isOldName(name, currentName);
    const recorded = nameTimelineOf(userId).filter(isOld);
    // a name ranked under but missing from the code book (shouldn't happen): placed by season
    for (const name of latestSeason.keys()) {
        if (isOld(name) && !recorded.includes(name)) recorded.push(name);
    }
    return latestSpellings(orderNames(recorded, (name) => latestSeason.get(name)).reverse());
}

/** Fetches a season from Ninja Kiwi, keeps it in memory and stores it in Mongo */
export function updateLeaderboard(
    season: SeasonInfo,
    priority: Priority = 'normal',
): Promise<void> {
    const id = season.seasonId;
    const running = inFlight.get(id);
    if (running) return running;

    const job = (async () => {
        logger.debug(`Updating leaderboard of season ${id} (${priority})`);
        const players = await fetchLeaderboard(id, priority);
        if (players.length === 0) {
            logger.error(`Season ${id}: empty leaderboard, keeping the previous cache`);
            return;
        }
        const updatedAt = new Date();
        const final = !season.live;
        remember(id, players, updatedAt, final);
        await storeLeaderboard({ seasonId: id, players, updatedAt, final });
        logger.debug(`Season ${id}: ${players.length} players cached${final ? ' (final)' : ''}`);
    })()
        .catch((error) => logger.error(`Leaderboard update of season ${id} failed: ${error}`))
        .finally(() => inFlight.delete(id));

    inFlight.set(id, job);
    return job;
}

export const getCachedLeaderboard = (seasonId: number) => cache.get(seasonId) ?? null;

/**
 * What a visitor's request goes through: memory, then MongoDB. Never Ninja Kiwi: a season we
 * don't have yet comes with the background jobs (live refresh, warmPastSeasons).
 * A season stored while live and ended since is served as stored until its final copy arrives.
 */
export async function readLeaderboard(season: SeasonInfo): Promise<LeaderboardEntry | null> {
    const inMemory = cache.get(season.seasonId);
    if (inMemory) return inMemory;
    const stored = await loadStoredLeaderboard(season.seasonId);
    if (!stored || stored.players.length === 0) return null;
    remember(season.seasonId, stored.players, new Date(stored.updatedAt), stored.final);
    return cache.get(season.seasonId)!;
}

/** Background jobs only: memory, then MongoDB, then Ninja Kiwi (low priority). */
export async function ensureLeaderboard(season: SeasonInfo): Promise<LeaderboardEntry | null> {
    const id = season.seasonId;
    const inMemory = cache.get(id);
    if (inMemory && (inMemory.final || season.live)) return inMemory;

    if (!inMemory) {
        const stored = await loadStoredLeaderboard(id);
        if (stored && stored.players.length > 0) {
            remember(id, stored.players, new Date(stored.updatedAt), stored.final);
            // a stored live snapshot is served right away; the scheduler refreshes it
            if (stored.final || season.live) return cache.get(id)!;
        }
    }

    // missing, or stored while the season was still live and it has ended since
    await updateLeaderboard(season, 'low');
    return cache.get(id) ?? null;
}

export async function getLeaderboardPlayers(season: SeasonInfo, maxAgeMs = env.NK_FETCH_INTERVAL) {
    const entry = cache.get(season.seasonId) ?? (await ensureLeaderboard(season));
    if (!entry || (!entry.final && Date.now() - entry.updatedAt.getTime() > maxAgeMs)) {
        await updateLeaderboard(season);
    }
    return cache.get(season.seasonId)?.players ?? [];
}

/**
 * Background, low priority: fetch every finished season not stored as final yet (new, or
 * stored while it was live). Runs with every live refresh, so an ended season gets its final
 * copy soon after NK closes it.
 */
let warming = false;
async function warmPastSeasons() {
    if (warming) return;
    warming = true;
    try {
        await warmMissingSeasons();
    } finally {
        warming = false;
    }
}

async function warmMissingSeasons() {
    const stored = await listFinalSeasonIds();
    const missing = getSeasons().filter((s) => !s.live && !s.archived && !stored.has(s.seasonId));
    if (missing.length === 0) return;

    logger.debug(
        `Warming ${missing.length} past season(s): ${missing.map((s) => s.seasonId).join(', ')}`,
    );
    for (const season of missing) {
        if (cache.get(season.seasonId)?.final) continue;
        await updateLeaderboard(season, 'low');
    }
    logger.debug('Past seasons warmed');
}

/** Rank history needs every stored season; only their ranks are kept in memory */
async function indexStoredSeasons() {
    const stored = await loadAllStoredLeaderboards();
    for (const entry of stored) {
        if (!seasonRanks.has(entry.seasonId)) indexRanks(entry.seasonId, entry.players);
    }
    logger.debug(`Rank history: ${stored.length} stored season(s) indexed`);
}

export async function startLeaderboardScheduler() {
    await indexStoredSeasons();
    const live = getLiveSeason();
    if (live) {
        // serve the last stored snapshot at once, then refresh it
        await ensureLeaderboard(live);
        void updateLeaderboard(live);
    } else {
        logger.error('Leaderboard: no live season at startup, waiting for the next run');
    }

    scheduleEvery(
        'leaderboard-live',
        async () => {
            const season = getLiveSeason();
            if (season) await updateLeaderboard(season);
            await warmPastSeasons();
        },
        env.NK_FETCH_INTERVAL,
    );

    void warmPastSeasons().catch((error) => logger.error(`Warming past seasons failed: ${error}`));
}

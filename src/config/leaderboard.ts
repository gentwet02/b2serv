/** Leaderboard ranges the stats and compare sides can be. */
export const VERSUS_RANGES = ['t10', 't25', 't50', 't100', 't25p', 't50p', 't75p', 'all'] as const;

/**
 * The Hall of Masters' season medals, by NK's badge names: a place first (best first), then a
 * share of the leaderboard (%), and the plain medal for everyone else on it.
 */
export const HOM_MEDAL_PLACES = [
    [1, 'Arena_Master_1st'],
    [2, 'Arena_Master_2nd'],
    [3, 'Arena_Master_3rd'],
    [10, 'Arena_Master_Top10'],
    [25, 'Arena_Master_Top25'],
    [50, 'Arena_Master_Top50'],
    [100, 'Arena_Master_Top100'],
] as const;
export const HOM_MEDAL_SHARES = [
    [10, 'Arena_Master_Top10Percent'],
    [25, 'Arena_Master_Top25Percent'],
    [50, 'Arena_Master_Top50Percent'],
    [75, 'Arena_Master_Top75Percent'],
] as const;
export const HOM_MEDAL_DEFAULT = 'Arena_Master';

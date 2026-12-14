import * as v from 'valibot'

/**
 * The public log history the server saves at shutdown, as
 * `logs/public-logs.json` under its working directory, and reads back when it
 * starts. Events logged since the last start live only in memory until then.
 */
export const PUBLIC_LOG_HISTORY_FILE = 'public-logs.json'
export const PUBLIC_LOG_HISTORY_VERSION = 2

export const persistedHistorySchema = v.pipe(
	v.string(),
	v.parseJson(),
	v.object({
		version: v.literal(PUBLIC_LOG_HISTORY_VERSION),
		firstId: v.pipe(
			v.number(),
			v.integer(),
			v.maxValue(Number.MAX_SAFE_INTEGER),
		),
		entries: v.array(v.string()),
	}),
)

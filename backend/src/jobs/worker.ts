import { Redis } from 'ioredis';
import type { AppConfig } from '../app/config';
import { log } from '../lib/logger';
import { DEAD_KEY, MAX_RETRIES, QUEUE_KEY, WORKING_KEY, type Job } from './index';
import { runTask, UnknownTaskError } from './tasks';

/** The newest dead jobs that are kept, so the list cannot grow for ever. */
const DEAD_KEEP = 200;
const CLAIM_TIMEOUT_SECONDS = 5;
/** Pause after claiming a job that is not due, so waiting retries do not spin the loop. */
const NOT_DUE_PAUSE_MS = 500;

/** What happens to a claimed payload. */
export type Outcome =
	| { kind: 'done' }
	/** Claimed before its retry time: back on the queue as it was. */
	| { kind: 'not-due' }
	/** Failed with tries left: `payload` goes back on the queue. */
	| { kind: 'retry'; payload: string }
	/** Never going to work: `payload` goes on the dead list. */
	| { kind: 'dead'; payload: string };

function readJob(raw: string): Job | null {
	try {
		const job = JSON.parse(raw) as Job | null;
		return typeof job?.task === 'string' ? job : null;
	} catch {
		return null;
	}
}

/** Retries are 5, 25 and 125 s apart, so a short outage does not use them all up at once. */
function afterFailure(job: Job, reason: string): Outcome {
	const attempt = (job.attempt ?? 0) + 1;
	const failed: Job = { ...job, attempt, last_error: reason.slice(0, 500) };
	if (attempt > MAX_RETRIES) {
		log.error(`job ${job.id} (${job.task}) failed permanently: ${reason}`);
		delete failed.not_before;
		return { kind: 'dead', payload: JSON.stringify(failed) };
	}
	const wait = 5 ** attempt;
	log.warn(`job ${job.id} (${job.task}) failed: ${reason}; retry ${attempt}/${MAX_RETRIES} in ${wait}s`);
	failed.not_before = new Date(Date.now() + wait * 1000).toISOString();
	return { kind: 'retry', payload: JSON.stringify(failed) };
}

/** Run a claimed payload and say what to do with it. */
export async function processPayload(raw: string, run: (job: Job) => Promise<void> = runTask): Promise<Outcome> {
	const job = readJob(raw);
	if (!job) {
		log.error('unreadable job payload, moved to the dead list');
		return { kind: 'dead', payload: raw };
	}
	if (job.not_before && Date.parse(job.not_before) > Date.now()) return { kind: 'not-due' };
	try {
		await run(job);
	} catch (error) {
		if (error instanceof UnknownTaskError) {
			log.error(`job ${job.id}: unknown task '${job.task}', moved to the dead list`);
			return { kind: 'dead', payload: raw };
		}
		return afterFailure(job, error instanceof Error ? error.message : String(error));
	}
	log.info(`job ${job.id} (${job.task}) done`);
	return { kind: 'done' };
}

/** Take the oldest waiting job, recording the claim in the same command. Null when none came. */
export function claim(redis: Pick<Redis, 'blmove'>) {
	return redis.blmove(QUEUE_KEY, WORKING_KEY, 'RIGHT', 'LEFT', CLAIM_TIMEOUT_SECONDS);
}

/** Account for a claimed job in one transaction, so a crash cannot lose it halfway. */
export async function settle(redis: Pick<Redis, 'multi'>, claimed: string, outcome: Outcome) {
	const transaction = redis.multi();
	if (outcome.kind === 'not-due') transaction.lpush(QUEUE_KEY, claimed);
	if (outcome.kind === 'retry') transaction.lpush(QUEUE_KEY, outcome.payload);
	if (outcome.kind === 'dead') {
		transaction.lpush(DEAD_KEY, outcome.payload).ltrim(DEAD_KEY, 0, DEAD_KEEP - 1);
	}
	await transaction.lrem(WORKING_KEY, 1, claimed).exec();
}

/** Whatever is still in the working list belongs to a worker that is gone: queue it again. */
export async function reclaim(redis: Pick<Redis, 'lmove'>) {
	let moved = 0;
	while ((await redis.lmove(WORKING_KEY, QUEUE_KEY, 'RIGHT', 'LEFT')) !== null) moved += 1;
	return moved;
}

/** The worker loop. Returns after SIGINT / SIGTERM; reconnects when Redis goes away. */
export async function runWorker(config: Pick<AppConfig, 'redisHost' | 'redisPort' | 'redisDb' | 'redisPassword'>) {
	const redis = new Redis({
		host: config.redisHost,
		port: config.redisPort,
		db: config.redisDb,
		password: config.redisPassword || undefined,
		maxRetriesPerRequest: null,
		retryStrategy: (times) => Math.min(times * 500, 5000)
	});
	// Waiting for a job blocks its connection, so it has one of its own: stopping cuts the wait
	// short, while a job that has started is still finished and accounted for on the other.
	const waiting = redis.duplicate();
	for (const connection of [redis, waiting]) {
		connection.on('error', (error: Error) => log.warn('redis error', { error: error.message }));
	}

	let stopping = false;
	const stop = () => {
		if (stopping) return;
		stopping = true;
		log.info('worker shutting down');
		waiting.disconnect();
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);

	log.info(`worker started, waiting for jobs on ${QUEUE_KEY}`);
	let reclaimed = false;
	while (!stopping) {
		try {
			// At start only: later the working list can hold a job another worker is running right now.
			if (!reclaimed) {
				const count = await reclaim(waiting);
				if (count > 0) log.warn(`re-queued ${count} job(s) a previous worker did not finish`);
				reclaimed = true;
			}
			const claimed = await claim(waiting);
			if (claimed === null) continue;
			const outcome = await processPayload(claimed);
			await settle(redis, claimed, outcome);
			if (outcome.kind === 'not-due') await Bun.sleep(NOT_DUE_PAUSE_MS);
		} catch (error) {
			if (stopping) break;
			log.warn('redis error, retrying', { error: error instanceof Error ? error.message : String(error) });
			await Bun.sleep(2000);
		}
	}
	redis.disconnect();
}

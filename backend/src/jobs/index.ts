// Redis list job protocol (CONTRACT.md, "Jobs"). No queue library.
//
//   enqueue  LPUSH foxg:jobs {"id","task","args","enqueued_at"}
//   claim    BLMOVE foxg:jobs foxg:jobs:working RIGHT LEFT 5
//
// A job leaves the working list only once it is done, re-queued for another try, or written to the
// dead list, so a worker that dies loses nothing. It can run twice: every task must be safe to repeat.

/** Jobs waiting for a worker. */
export const QUEUE_KEY = 'foxg:jobs';
/** Jobs a worker has claimed and not yet accounted for. */
export const WORKING_KEY = 'foxg:jobs:working';
/** Jobs that were given up on. */
export const DEAD_KEY = 'foxg:jobs:dead';
/** A failed task is tried again at most this many times. */
export const MAX_RETRIES = 3;

export type Job = {
	id: string;
	task: string;
	args: Record<string, unknown>;
	enqueued_at: string;
	/** How many times it has failed. */
	attempt?: number;
	/** Set on a retry: do not run before this (ISO-8601 UTC). */
	not_before?: string;
	last_error?: string;
};

export function newJob(task: string, args: Record<string, unknown>): Job {
	return { id: crypto.randomUUID(), task, args, enqueued_at: new Date().toISOString() };
}

export type JobQueue = {
	/** Returns the job id. Rejects with a readable message when Redis is down. */
	enqueue(task: string, args: Record<string, unknown>): Promise<string>;
};

/** In-memory queue for tests. */
export function memoryJobs(): JobQueue & { jobs: Job[]; failWith(message: string | null): void } {
	const jobs: Job[] = [];
	let failure: string | null = null;
	return {
		jobs,
		failWith(message) {
			failure = message;
		},
		async enqueue(task, args) {
			if (failure) throw new Error(failure);
			const job = newJob(task, args);
			jobs.push(job);
			return job.id;
		}
	};
}

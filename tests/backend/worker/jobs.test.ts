import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { DEAD_KEY, QUEUE_KEY, WORKING_KEY, newJob, type Job } from '../../../backend/src/jobs';
import { claim, processPayload, reclaim, settle, type Outcome } from '../../../backend/src/jobs/worker';

const fail = async () => {
	throw new Error('boom');
};

function payloadOf(outcome: Outcome, kind: 'retry' | 'dead'): Job {
	expect(outcome.kind).toBe(kind);
	return JSON.parse((outcome as { payload: string }).payload) as Job;
}

describe('jobs: what happens to a payload', () => {
	let lines: string[];
	const original = { log: console.log, error: console.error };

	beforeEach(() => {
		lines = [];
		console.log = console.error = (line: string) => void lines.push(String(line));
	});

	afterEach(() => {
		Object.assign(console, original);
		setSystemTime();
	});

	test('job payload shape', () => {
		const job = newJob('ping', { message: 'hi' });
		expect(QUEUE_KEY).toBe('foxg:jobs');
		expect(Object.keys(job).sort()).toEqual(['args', 'enqueued_at', 'id', 'task']);
		expect(job.enqueued_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
	});

	test('ping logs "ping job received: <message>" and is done', async () => {
		expect(await processPayload(JSON.stringify(newJob('ping', { message: 'contract' })))).toEqual({ kind: 'done' });
		expect(lines.some((line) => line.includes('ping job received: contract'))).toBe(true);
	});

	test('unknown tasks and unreadable payloads go to the dead list untouched', async () => {
		const unknown = [JSON.stringify(newJob('nope', {})), JSON.stringify(newJob('toString', {}))];
		for (const raw of [...unknown, 'not json', 'null', '{"id":"1"}']) {
			expect(await processPayload(raw)).toEqual({ kind: 'dead', payload: raw });
		}
	});

	test('a failing task is retried 5, 25 and 125 s later, then given up on', async () => {
		let now = Date.parse('2026-01-01T00:00:00.000Z');
		setSystemTime(new Date(now));
		const job = newJob('ping', { message: 'hi' });
		let raw = JSON.stringify(job);
		for (const [attempt, wait] of [
			[1, 5],
			[2, 25],
			[3, 125]
		] as const) {
			const next = payloadOf(await processPayload(raw, fail), 'retry');
			expect(next).toMatchObject({ id: job.id, task: 'ping', args: { message: 'hi' }, attempt, last_error: 'boom' });
			expect(Date.parse(next.not_before!) - now).toBe(wait * 1000);
			now += wait * 1000;
			setSystemTime(new Date(now));
			raw = JSON.stringify(next);
		}
		const dead = payloadOf(await processPayload(raw, fail), 'dead');
		expect(dead).toMatchObject({ attempt: 4, last_error: 'boom' });
		expect(dead.not_before).toBeUndefined();
	});

	test('a retry is left alone until its time', async () => {
		const early = { ...newJob('ping', {}), attempt: 1, not_before: new Date(Date.now() + 60_000).toISOString() };
		expect(await processPayload(JSON.stringify(early), fail)).toEqual({ kind: 'not-due' });
		const due = { ...early, not_before: new Date(Date.now() - 1).toISOString() };
		expect(await processPayload(JSON.stringify(due))).toEqual({ kind: 'done' });
	});
});

/** The few list commands the worker uses, in memory. Index 0 is the left end. */
function fakeRedis() {
	const lists = new Map<string, string[]>();
	const list = (key: string) => lists.get(key) ?? lists.set(key, []).get(key)!;
	const move = async (from: string, to: string) => {
		const item = list(from).pop();
		if (item === undefined) return null;
		list(to).unshift(item);
		return item;
	};
	const multi = () => {
		const queued: (() => void)[] = [];
		const transaction = {
			lpush(key: string, value: string) {
				queued.push(() => list(key).unshift(value));
				return transaction;
			},
			ltrim(key: string, start: number, stop: number) {
				queued.push(() => lists.set(key, list(key).slice(start, stop + 1)));
				return transaction;
			},
			lrem(key: string, _count: number, value: string) {
				queued.push(() => {
					const at = list(key).indexOf(value);
					if (at >= 0) list(key).splice(at, 1);
				});
				return transaction;
			},
			async exec() {
				for (const command of queued) command();
				return [];
			}
		};
		return transaction;
	};
	return { list, redis: { blmove: move, lmove: move, multi } as unknown as Parameters<typeof claim>[0] & Parameters<typeof settle>[0] & Parameters<typeof reclaim>[0] };
}

describe('jobs: the Redis lists', () => {
	let list: ReturnType<typeof fakeRedis>['list'];
	let redis: ReturnType<typeof fakeRedis>['redis'];
	const enqueue = (payload: string) => list(QUEUE_KEY).unshift(payload);

	beforeEach(() => {
		({ list, redis } = fakeRedis());
	});

	test('the oldest job is claimed and held in the working list until it is settled', async () => {
		enqueue('first');
		enqueue('second');
		expect(await claim(redis)).toBe('first');
		expect(list(QUEUE_KEY)).toEqual(['second']);
		expect(list(WORKING_KEY)).toEqual(['first']);
		await settle(redis, 'first', { kind: 'done' });
		expect(list(WORKING_KEY)).toEqual([]);
	});

	test('a job whose worker died goes to the next one', async () => {
		enqueue('first');
		enqueue('second');
		await claim(redis);
		await claim(redis);
		expect(await reclaim(redis)).toBe(2);
		expect(list(WORKING_KEY)).toEqual([]);
		expect(await claim(redis)).toBe('first');
		expect(await claim(redis)).toBe('second');
	});

	test('a retry and a not-due job go back on the queue', async () => {
		const cases: [Outcome, string][] = [
			[{ kind: 'not-due' }, 'job'],
			[{ kind: 'retry', payload: 'job, attempt 1' }, 'job, attempt 1']
		];
		for (const [outcome, queued] of cases) {
			({ list, redis } = fakeRedis());
			enqueue('job');
			await claim(redis);
			await settle(redis, 'job', outcome);
			expect(list(QUEUE_KEY)).toEqual([queued]);
			expect(list(WORKING_KEY)).toEqual([]);
			expect(list(DEAD_KEY)).toEqual([]);
		}
	});

	test('the newest 200 dead jobs are kept', async () => {
		for (let n = 1; n <= 205; n++) {
			enqueue(`job ${n}`);
			await claim(redis);
			await settle(redis, `job ${n}`, { kind: 'dead', payload: `job ${n}` });
		}
		expect(list(DEAD_KEY)).toHaveLength(200);
		expect(list(DEAD_KEY)[0]).toBe('job 205');
		expect(list(DEAD_KEY).at(-1)).toBe('job 6');
		expect(list(WORKING_KEY)).toEqual([]);
	});
});

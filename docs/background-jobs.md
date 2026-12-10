# Background jobs

Jobs are Redis lists and a worker (`backend/src/jobs/worker.ts`). The protocol is in [CONTRACT.md](../../../../CONTRACT.md). There is no queue library (BullMQ was removed).

- Enqueue from a service after the database write succeeds (`JobQueue.enqueue(task, args)` in `backend/src/jobs`). Do not run long work inside the request.
- Register a task in `backend/src/jobs/tasks.ts`. `ping` is the example and logs `ping job received: <message>`.
- The worker claims a job with `BLMOVE foxg:jobs foxg:jobs:working RIGHT LEFT 5`, so the job stays in Redis until it is done. Stopping the worker lets the running job finish.
- **A task must be safe to run twice.** A job is removed only once it is accounted for. One that a dying worker held is queued again when a worker next starts (so is one that a second, live worker is running at that moment).
- A task that fails is retried after 5, 25 and 125 seconds, then kept in `foxg:jobs:dead` (the newest 200). An unknown task or an unreadable payload goes there at once. Look there when something did not happen: `redis-cli lrange foxg:jobs:dead 0 -1`.
- `POST /api/v1/private/jobs/ping?message=hi` enqueues a ping (`ENVIRONMENT=local` only). A missing Redis returns 503.

The full profile starts Redis and the worker. Slim mode omits both. Production always includes the worker.

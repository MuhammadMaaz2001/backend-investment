import pg from "pg";

/**
 * A pg pool whose connections run one query at a time.
 *
 * Why: inside an interactive transaction every statement goes down one connection, and Prisma loads the relations of a single `include` (or a
 * nested `select`) with several queries started together. pg queues them itself, so nothing ever ran wrongly, but it warns "Calling client.query()
 * when the client is already executing a query" and says a later pg will refuse. The queries are Prisma's own, started inside its client; there is
 * no per-query switch for them, so the connection takes them in turn instead. Order is the order they were asked in, which is the order pg already
 * used, so results are identical.
 */
export function serialiseQueries(client: pg.PoolClient | pg.Client): void {
  const original = client.query.bind(client) as (...args: unknown[]) => unknown;
  let tail: Promise<unknown> = Promise.resolve();

  (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const last = args[args.length - 1];
    if (typeof last === "function") {
      // Callback style (what pg's own pool.query uses): start it when the one before has finished, and let the next wait for this one's callback.
      tail = tail.then(
        () =>
          new Promise<void>((done) => {
            args[args.length - 1] = (...results: unknown[]) => {
              done();
              (last as (...a: unknown[]) => void)(...results);
            };
            original(...args);
          }),
      );
      return undefined;
    }
    const run = tail.then(() => original(...args));
    tail = run.catch(() => undefined);
    return run;
  };
}

/**
 * A pg connection that takes one query at a time. Handed to a pool as its `Client`, so every connection the pool opens, now or after Prisma has
 * disconnected and connected again, is one of these.
 */
export class SerialisedClient extends pg.Client {
  constructor(config?: string | pg.ClientConfig) {
    super(config);
    serialiseQueries(this);
  }
}

export function createSerialisedPool(config: pg.PoolConfig): pg.Pool {
  return new pg.Pool({ ...config, Client: SerialisedClient });
}

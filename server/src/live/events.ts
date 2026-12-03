import type { Redis } from "ioredis";
import type pg from "pg";

/** Each user's account events go out on `account:<user id>`. The gateway listens to all of them. */
export const ACCOUNT_CHANNEL_PREFIX = "account:";

export type AccountEvent = { reason: "fill" };

/**
 * Tells each owner's open pages that their orders filled. The event carries no balances: the page
 * reloads them, so there is one source of truth and a lost message costs one stale view, not
 * wrong money. Publishing is best effort; the fill has already been committed.
 */
export async function publishFills(
  redis: Redis,
  pool: pg.Pool,
  orderIds: bigint[],
  prefix = ACCOUNT_CHANNEL_PREFIX,
): Promise<void> {
  if (orderIds.length === 0) return;
  const { rows } = await pool.query<{ user_id: bigint }>("SELECT DISTINCT user_id FROM orders WHERE id = ANY($1)", [
    orderIds,
  ]);
  const event = JSON.stringify({ reason: "fill" } satisfies AccountEvent);
  await Promise.all(rows.map((r) => redis.publish(`${prefix}${r.user_id}`, event)));
}

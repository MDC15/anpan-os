/**
 * This server process: random, new on every start, and says nothing else about it.
 *
 * /api/health reports it, so a page waiting out a restart can tell the process that came back
 * from the one that has not stopped yet.
 */
export const INSTANCE_ID = crypto.randomUUID();

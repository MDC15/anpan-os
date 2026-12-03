import { and, desc, eq, like, lt, lte, or, sql } from "drizzle-orm";
import { db } from "../db/index";
import { terminalCommands } from "../db/schema";
import type { NewTerminalCommand, TerminalCommand } from "../db/schema";

/** Commands kept; the oldest go first. */
export const KEPT_COMMANDS = 10_000;
/** Commands per page of the list. */
export const COMMANDS_PAGE = 100;

/** The record of commands run in browser terminals. */
export class TerminalCommandStore {
  /** Record a command that started, and return its id. */
  static async start(row: NewTerminalCommand): Promise<number> {
    const [added] = await db.insert(terminalCommands).values(row).returning({ id: terminalCommands.id });
    const id = added!.id;
    // Ids only grow, so this is the oldest ones. Failing to drop them must not lose the new one.
    await db.delete(terminalCommands).where(lte(terminalCommands.id, id - KEPT_COMMANDS))
      .catch(e => console.error("[terminal] could not drop old commands:", e));
    return id;
  }

  static async end(id: number, exitCode: number, endedAt: Date): Promise<void> {
    await db.update(terminalCommands).set({ exitCode, endedAt }).where(eq(terminalCommands.id, id));
  }

  /**
   * The latest commands, newest first: those before `before`, and with `search` in the
   * command or its folder. `more` says whether older ones match too.
   */
  static async list({ search, before }: { search?: string; before?: number } = {}): Promise<{ commands: TerminalCommand[]; more: boolean }> {
    const pattern = `%${(search ?? "").replace(/[\\%_]/g, "\\$&")}%`;
    const rows = await db.select().from(terminalCommands)
      .where(and(
        before === undefined ? undefined : lt(terminalCommands.id, before),
        search ? or(
          sql`${like(terminalCommands.command, pattern)} escape '\\'`,
          sql`${like(terminalCommands.cwd, pattern)} escape '\\'`,
        ) : undefined,
      ))
      .orderBy(desc(terminalCommands.id))
      .limit(COMMANDS_PAGE + 1);
    return { commands: rows.slice(0, COMMANDS_PAGE), more: rows.length > COMMANDS_PAGE };
  }

  /** Forget every command. */
  static async clear(): Promise<void> {
    await db.delete(terminalCommands);
  }
}

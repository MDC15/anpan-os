CREATE TABLE `terminal_commands` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`terminal_id` text NOT NULL,
	`username` text NOT NULL,
	`system_user` text NOT NULL,
	`cwd` text NOT NULL,
	`command` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`exit_code` integer
);

/**
 * Data contract and token rules for the @file mention picker. The host builds
 * the list (core/file-mention-index.ts); the webview renders it and resolves
 * the compact tokens back to real paths on send (tools/modal-prompt/components/file-mention).
 */

export type FileMentionEntry = {
	name: string;
	/** Real path sent to the CLI: relative to the first workspace folder (the CLI's cwd), absolute for other roots. */
	path: string;
	/** Compact alias shown in the textarea: "~/" + the shortest path suffix no other entry shares. */
	displayPath?: string;
	isDirectory: boolean;
};

/**
 * One answer from the host. complete: `files` is the whole workspace list, so
 * the webview can filter it locally for any query. Otherwise the workspace is
 * too big to ship whole and `files` holds only the best candidates for the
 * query that was asked — ask again when the query changes.
 */
export type FileMentionList = {
	files: FileMentionEntry[];
	complete: boolean;
	/** Paths (as in FileMentionEntry.path) of files open in editor tabs, the active one first. */
	open?: string[];
};

export type FileMentionRequest = (query: string) => Promise<FileMentionList>;

/** An @mention token, after whitespace or at the start: @"quoted path with spaces" or @path. */
export const mentionTokenPattern = /(?<=^|\s)@(?:"[^"\n]+"|\S+)/g;

/** Write a path as an @mention token, quoted when it contains whitespace (Claude Code's @"…" form). */
export function formatMentionToken(path: string): string {
	return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

/**
 * Give every entry a compact "~/…" alias no other entry shares: the bare name
 * when it is unique, otherwise as many parent folders as it takes
 * (~/launcher/index.ts vs ~/panel-tab/index.ts). A folder never clashes with
 * a file of the same name because its token ends in "/". Unique aliases are
 * what let the webview map each token back to exactly one real path.
 */
export function assignMentionDisplayPaths(entries: FileMentionEntry[]): void {
	type Pending = { entry: FileMentionEntry; segments: string[]; depth: number };

	const suffix = (p: Pending) => p.segments.slice(-p.depth).join('/');
	let pending: Pending[] = entries.map((entry) => ({
		entry,
		segments: entry.path.split('/').filter(Boolean),
		depth: 1,
	}));

	// Every round compares suffixes of the same depth, so an alias settled in an
	// earlier (shorter) round can never equal a longer one settled later.
	while (pending.length > 0) {
		const groups = new Map<string, Pending[]>();
		for (const p of pending) {
			const key = `${suffix(p)}${p.entry.isDirectory ? '/' : ''}`;
			const group = groups.get(key);
			if (group) {
				group.push(p);
			} else {
				groups.set(key, [p]);
			}
		}

		const next: Pending[] = [];
		for (const group of groups.values()) {
			for (const p of group) {
				if (group.length > 1 && p.depth < p.segments.length) {
					p.depth += 1;
					next.push(p);
				} else {
					p.entry.displayPath = `~/${suffix(p)}`;
				}
			}
		}
		pending = next;
	}
}

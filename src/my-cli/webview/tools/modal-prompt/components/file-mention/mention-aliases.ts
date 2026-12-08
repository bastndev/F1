/**
 * Compact @~/… tokens shown in the prompt textarea ↔ the real paths sent to
 * the CLI. Module-level on purpose: drafts and prompt history outlive one
 * prompt mount, and their tokens must still resolve after the modal reopens.
 */
import {
	formatMentionToken,
	mentionTokenPattern,
	type FileMentionEntry,
	type FileMentionList,
} from '../../../../../shared/prompt/file-mention';

// Tokens the user picked from the list. A list refresh never overwrites them,
// so a picked @~/index.ts keeps pointing at the index.ts that was chosen.
const pickedAliases = new Map<string, string>();
// Tokens of the latest workspace list, so recalled history and hand-typed
// @~/… tokens resolve too. The host makes every alias unique within a list.
let listAliases = new Map<string, string>();

const getEntryRealPath = (entry: FileMentionEntry) => {
	return entry.isDirectory && !entry.path.endsWith('/') ? `${entry.path}/` : entry.path;
};

const getEntryInsertPath = (entry: FileMentionEntry) => {
	const displayPath = entry.displayPath || entry.path;
	return entry.isDirectory && !displayPath.endsWith('/') ? `${displayPath}/` : displayPath;
};

/** The token the textarea shows for an entry: @~/name, or @"~/name with spaces". */
const getEntryToken = (entry: FileMentionEntry) => formatMentionToken(getEntryInsertPath(entry));

/** Pin the token for an entry the user picked; returns the token to insert. */
export function rememberPickedMention(entry: FileMentionEntry): string {
	const token = getEntryToken(entry);
	pickedAliases.set(token, getEntryRealPath(entry));
	return token;
}

/** Record the aliases of a list the host sent. */
export function rememberListAliases(list: FileMentionList): void {
	// A complete list replaces the previous one, so deleted files drop out;
	// a partial list (big workspace, one query's candidates) only adds.
	const aliases = list.complete ? new Map<string, string>() : listAliases;
	for (const entry of list.files) {
		aliases.set(getEntryToken(entry), getEntryRealPath(entry));
	}
	listAliases = aliases;
}

/** Swap every compact @~/… token for the real path, right before the text goes to the CLI. */
export function resolveFileMentionAliases(text: string): string {
	return text.replace(mentionTokenPattern, (token) => {
		const realPath = pickedAliases.get(token) ?? listAliases.get(token);
		if (realPath) {
			return formatMentionToken(realPath);
		}

		// Unknown alias (stale history, typed by hand): just drop the cosmetic "~/".
		if (token.startsWith('@~/')) {
			return `@${token.slice(3)}`;
		}
		if (token.startsWith('@"~/')) {
			return `@"${token.slice(4)}`;
		}

		return token;
	});
}

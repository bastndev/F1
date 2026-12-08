/**
 * In-memory list of the workspace's files and folders for the @-mention picker.
 *
 * Built by one breadth-first walk that prunes before reading: node_modules,
 * dist, out, dot-folders and .gitignore matches are never entered, so the size
 * cap is spent on paths the user can actually mention, shallow ones first, and
 * the result is the same on every run. The list is kept until a file or folder
 * is created or deleted, so every "@" after the first is answered from memory.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import { assignMentionDisplayPaths, type FileMentionEntry, type FileMentionList } from '../shared/prompt/file-mention';
import { fuzzyMatch } from '../shared/prompt/fuzzy-match';
import { getWorkspaceGitignoreRules, isGitignoredPath } from './gitignore';

// Folders never listed nor entered, at any depth (dot-folders are skipped too).
const excludedDirNames = new Set(['node_modules', '.git', 'dist', 'out']);

// Dotfiles worth mentioning; every other dot-name stays hidden.
const visibleDotfiles = new Set([
	'.babelrc',
	'.browserslistrc',
	'.dockerignore',
	'.editorconfig',
	'.env.example',
	'.env.local.example',
	'.eslintignore',
	'.eslintrc',
	'.eslintrc.cjs',
	'.eslintrc.js',
	'.eslintrc.json',
	'.gitattributes',
	'.gitignore',
	'.npmignore',
	'.npmrc',
	'.prettierignore',
	'.prettierrc',
	'.prettierrc.cjs',
	'.prettierrc.js',
	'.prettierrc.json',
	'.stylelintignore',
	'.stylelintrc',
	'.vscodeignore',
]);

// Ceiling on the walk so a huge monorepo can't stall the host or bloat memory.
const maxIndexEntries = 20000;
// Up to this many entries the webview gets the whole list and filters locally;
// past it the host pre-filters per query (see FileMentionList.complete).
const maxReplyEntries = 5000;
// Directories read in parallel during the walk.
const walkConcurrency = 16;
// Open editor tabs reported per request (the picker lists them first).
const maxOpenEditors = 12;

type IndexSnapshot = { entries: FileMentionEntry[]; truncated: boolean };

const isPrunedDirName = (name: string) => name.startsWith('.') || excludedDirNames.has(name);
const isVisibleFileName = (name: string) => !name.startsWith('.') || visibleDotfiles.has(name);

export class FileMentionIndex implements vscode.Disposable {
	private snapshot?: Promise<IndexSnapshot>;
	private watchers: vscode.Disposable[] = [];

	/** The list for one picker request. `query` only matters when the workspace is too big to send whole. */
	public async list(query: string): Promise<FileMentionList> {
		const { entries, truncated } = await this.getSnapshot();
		// Read per request, never cached: tabs change without any file changing.
		const open = getOpenEditorPaths();
		if (!truncated && entries.length <= maxReplyEntries) {
			return { files: entries, complete: true, open };
		}
		return { files: pickCandidates(entries, query.trim(), open), complete: false, open };
	}

	public dispose() {
		this.watchers.forEach((watcher) => watcher.dispose());
		this.watchers = [];
		this.snapshot = undefined;
	}

	private getSnapshot(): Promise<IndexSnapshot> {
		this.ensureWatching();
		if (!this.snapshot) {
			const build = buildIndex();
			this.snapshot = build;
			// A failed walk must not stick: the next "@" retries it.
			build.catch(() => {
				if (this.snapshot === build) {
					this.snapshot = undefined;
				}
			});
		}
		return this.snapshot;
	}

	private readonly invalidate = () => {
		this.snapshot = undefined;
	};

	// Watchers start with the first request, so users who never type "@" pay nothing.
	private ensureWatching() {
		if (this.watchers.length > 0) {
			return;
		}

		// Created/deleted paths change the list; edits to file contents don't.
		const entriesWatcher = vscode.workspace.createFileSystemWatcher('**/*', false, true, false);
		const onEntryAddedOrRemoved = (uri: vscode.Uri) => {
			if (this.snapshot && !isInsidePrunedFolder(uri)) {
				this.invalidate();
			}
		};
		// A .gitignore edit can hide or reveal whole folders.
		const gitignoreWatcher = vscode.workspace.createFileSystemWatcher('**/.gitignore', true, false, true);

		this.watchers.push(
			entriesWatcher,
			entriesWatcher.onDidCreate(onEntryAddedOrRemoved),
			entriesWatcher.onDidDelete(onEntryAddedOrRemoved),
			gitignoreWatcher,
			gitignoreWatcher.onDidChange(this.invalidate),
			vscode.workspace.onDidChangeWorkspaceFolders(this.invalidate),
		);
	}
}

// Build output and node_modules churn constantly; changes in there can't touch the list.
function isInsidePrunedFolder(uri: vscode.Uri): boolean {
	const folder = vscode.workspace.getWorkspaceFolder(uri);
	if (!folder) {
		return true;
	}
	const segments = path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep);
	return segments.slice(0, -1).some(isPrunedDirName);
}

async function buildIndex(): Promise<IndexSnapshot> {
	const folders = vscode.workspace.workspaceFolders ?? [];
	const entries: FileMentionEntry[] = [];
	let truncated = false;

	for (const [index, folder] of folders.entries()) {
		// The CLI runs in the first folder: its paths stay relative, other roots get absolute ones.
		const base = index === 0 ? '' : folder.uri.fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
		if (await walkFolder(folder, base, entries)) {
			truncated = true;
			break;
		}
	}

	assignMentionDisplayPaths(entries);
	return { entries, truncated };
}

/** Breadth-first walk of one workspace folder into `entries`. Returns true when the cap cut it short. */
async function walkFolder(folder: vscode.WorkspaceFolder, base: string, entries: FileMentionEntry[]): Promise<boolean> {
	const rules = await getWorkspaceGitignoreRules(folder);
	let level = ['']; // folder-relative directories to read, one depth at a time

	while (level.length > 0) {
		const nextLevel: string[] = [];

		for (let start = 0; start < level.length; start += walkConcurrency) {
			const batch = level.slice(start, start + walkConcurrency);
			const listings = await Promise.all(batch.map((dir) => readDirectory(folder.uri, dir)));

			for (const [batchIndex, dir] of batch.entries()) {
				for (const [name, type] of listings[batchIndex]) {
					const isDirectory = (type & vscode.FileType.Directory) !== 0;
					if (isDirectory ? isPrunedDirName(name) : (type & vscode.FileType.File) === 0 || !isVisibleFileName(name)) {
						continue;
					}

					const relativePath = dir ? `${dir}/${name}` : name;
					if (isGitignoredPath(relativePath, isDirectory, rules)) {
						continue;
					}

					if (entries.length >= maxIndexEntries) {
						return true;
					}
					entries.push({ name, path: base ? `${base}/${relativePath}` : relativePath, isDirectory });

					// Symlinked folders are listed but not entered: a link back up the tree would loop forever.
					if (isDirectory && (type & vscode.FileType.SymbolicLink) === 0) {
						nextLevel.push(relativePath);
					}
				}
			}
		}

		level = nextLevel;
	}

	return false;
}

async function readDirectory(root: vscode.Uri, relativeDir: string): Promise<Array<[string, vscode.FileType]>> {
	try {
		const uri = relativeDir ? vscode.Uri.joinPath(root, ...relativeDir.split('/')) : root;
		return await vscode.workspace.fs.readDirectory(uri);
	} catch {
		return []; // unreadable folder — skip it
	}
}

/**
 * Files open in editor tabs, as index paths: the active tab first, then each
 * group's active tab, then the rest in tab order. Diff tabs count as their
 * modified side; anything outside the workspace folders is skipped.
 */
function getOpenEditorPaths(): string[] {
	const { tabGroups } = vscode.window;
	const tabs = [
		tabGroups.activeTabGroup.activeTab,
		...tabGroups.all.map((group) => group.activeTab),
		...tabGroups.all.flatMap((group) => group.tabs),
	];

	const paths: string[] = [];
	for (const tab of tabs) {
		const uri = getTabUri(tab);
		const indexPath = uri ? toIndexPath(uri) : undefined;
		if (indexPath && !paths.includes(indexPath)) {
			paths.push(indexPath);
			if (paths.length >= maxOpenEditors) {
				break;
			}
		}
	}
	return paths;
}

function getTabUri(tab: vscode.Tab | undefined): vscode.Uri | undefined {
	const input = tab?.input;
	if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputNotebook) {
		return input.uri;
	}
	if (input instanceof vscode.TabInputTextDiff) {
		return input.modified;
	}
	return undefined;
}

// Same path shape as the walk: relative in the first folder, absolute elsewhere.
function toIndexPath(uri: vscode.Uri): string | undefined {
	const folder = uri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
	if (!folder) {
		return undefined;
	}
	if (folder.index === 0) {
		return path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
	}
	return uri.fsPath.replace(/\\/g, '/');
}

// Big-workspace path: the best `maxReplyEntries` matches for the query, name
// matches first (the webview ranks the same way, then re-ranks what it gets).
function pickCandidates(entries: FileMentionEntry[], query: string, open: string[]): FileMentionEntry[] {
	if (!query) {
		// Open files first (the picker lists them on top), then walk order: shallowest first.
		const openSet = new Set(open);
		const openEntries = entries.filter((entry) => openSet.has(entry.path));
		return [...openEntries, ...entries.filter((entry) => !openSet.has(entry.path))].slice(0, maxReplyEntries);
	}

	const scored: Array<{ entry: FileMentionEntry; score: number }> = [];
	for (const entry of entries) {
		const nameMatch = fuzzyMatch(query, entry.name);
		const match = nameMatch ?? fuzzyMatch(query, entry.displayPath ?? '') ?? fuzzyMatch(query, entry.path);
		if (match) {
			scored.push({ entry, score: match.score + (nameMatch ? 1000 : 0) });
		}
	}

	return scored
		.sort((a, b) => b.score - a.score)
		.slice(0, maxReplyEntries)
		.map(({ entry }) => entry);
}

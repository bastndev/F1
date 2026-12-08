/**
 * Minimal matcher for a workspace folder's root .gitignore — enough to keep
 * ignored paths out of the @-mention list and the skills scan. Character
 * classes ([abc]) are not supported; they match literally.
 */
import * as vscode from 'vscode';

export type GitignoreRule = {
	negated: boolean;
	directoryOnly: boolean;
	anchored: boolean;
	/** Pattern without an inner '/': tested against each path segment. */
	segmentRegex?: RegExp;
	/** Pattern with a '/': tested against the whole path. Group 1 is whatever sits below a matched directory. */
	pathRegex?: RegExp;
};

export async function getWorkspaceGitignoreRules(workspaceFolder: vscode.WorkspaceFolder | undefined): Promise<GitignoreRule[]> {
	if (!workspaceFolder) {
		return [];
	}

	try {
		const gitignoreUri = vscode.Uri.joinPath(workspaceFolder.uri, '.gitignore');
		const content = Buffer.from(await vscode.workspace.fs.readFile(gitignoreUri)).toString('utf8');
		return parseGitignoreRules(content);
	} catch {
		return [];
	}
}

export function parseGitignoreRules(content: string): GitignoreRule[] {
	return content
		.split(/\r?\n/)
		.map(parseGitignoreRule)
		.filter((rule): rule is GitignoreRule => Boolean(rule));
}

function parseGitignoreRule(line: string): GitignoreRule | undefined {
	let pattern = line.replace(/\s+$/, '');
	if (!pattern) {
		return undefined;
	}

	if (pattern.startsWith('\\#')) {
		pattern = pattern.slice(1);
	} else if (pattern.startsWith('#')) {
		return undefined;
	}

	let negated = false;
	if (pattern.startsWith('\\!')) {
		pattern = pattern.slice(1);
	} else if (pattern.startsWith('!')) {
		negated = true;
		pattern = pattern.slice(1);
	}

	const anchored = pattern.startsWith('/');
	pattern = pattern.replace(/^\/+/, '');

	const directoryOnly = pattern.endsWith('/');
	pattern = pattern.replace(/\/+$/, '');
	if (!pattern) {
		return undefined;
	}

	const regexSource = gitignoreGlobToRegexSource(pattern);

	// Compiled once here — the @-mention walk tests every path against every rule.
	// A '/' inside the pattern anchors it to the .gitignore's folder (git semantics):
	// "src/gen" ignores src/gen, not packages/x/src/gen.
	if (pattern.includes('/')) {
		return { negated, directoryOnly, anchored, pathRegex: new RegExp(`^${regexSource}(/.*)?$`) };
	}

	return { negated, directoryOnly, anchored, segmentRegex: new RegExp(`^${regexSource}$`) };
}

export function isGitignoredPath(relativePath: string, isDirectory: boolean, rules: GitignoreRule[]): boolean {
	if (rules.length === 0) {
		return false;
	}

	const normalizedPath = normalizeRelativePath(relativePath);
	if (!normalizedPath) {
		return false;
	}

	let ignored = false;
	for (const rule of rules) {
		if (matchesGitignoreRule(rule, normalizedPath, isDirectory)) {
			ignored = !rule.negated;
		}
	}

	return ignored;
}

function matchesGitignoreRule(rule: GitignoreRule, relativePath: string, isDirectory: boolean): boolean {
	if (rule.segmentRegex) {
		const segmentRegex = rule.segmentRegex;
		const segments = relativePath.split('/').filter(Boolean);
		if (rule.anchored) {
			const [rootSegment] = segments;
			if (!rootSegment || !segmentRegex.test(rootSegment)) {
				return false;
			}

			if (!rule.directoryOnly) {
				return true;
			}

			return isDirectory || segments.length > 1;
		}

		return segments.some((segment, index) => {
			if (!segmentRegex.test(segment)) {
				return false;
			}

			if (!rule.directoryOnly) {
				return true;
			}

			return isDirectory || index < segments.length - 1;
		});
	}

	const match = rule.pathRegex?.exec(relativePath);
	if (!match) {
		return false;
	}

	// "dir/" rules only match directories: the path is one, or sits inside one.
	return !rule.directoryOnly || isDirectory || match[1] !== undefined;
}

function normalizeRelativePath(relativePath: string): string {
	return relativePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

function gitignoreGlobToRegexSource(pattern: string): string {
	let source = '';

	for (let index = 0; index < pattern.length; index += 1) {
		const char = pattern[index];

		if (char === '*') {
			const isDoubleStar = pattern[index + 1] === '*';
			if (isDoubleStar) {
				const consumesSlash = pattern[index + 2] === '/';
				source += consumesSlash ? '(?:.*\\/)?' : '.*';
				index += consumesSlash ? 2 : 1;
			} else {
				source += '[^/]*';
			}
			continue;
		}

		if (char === '?') {
			source += '[^/]';
			continue;
		}

		source += escapeRegexChar(char);
	}

	return source;
}

function escapeRegexChar(char: string): string {
	return /[|\\{}()[\]^$+?.]/.test(char) ? `\\${char}` : char;
}

/**
 * Workspace queries the prompt modal needs: the @-mention file list and the
 * skills installed under .agents/skills / .claude/skills. Both answer an
 * id-tagged request from the webview (see shared/protocol.ts).
 */
import * as vscode from 'vscode';
import type { FileMentionList, SkillRoot, WorkspaceSkill } from '../shared/prompt';
import type { InboundWebviewMessage } from '../shared/protocol';
import type { FileMentionIndex } from './file-mention-index';
import { getWorkspaceGitignoreRules, isGitignoredPath } from './gitignore';

export const handleWorkspaceListSkills = async (webview: vscode.Webview, message: InboundWebviewMessage) => {
	if (typeof message.id !== 'string') {
		return;
	}

	// A skill is a directory under one of these roots containing a SKILL.md.
	// Duplicated names collapse into one entry that remembers every root it
	// lives in, so the webview can resolve the right copy per active CLI.
	const skillRoots: Array<{ id: SkillRoot; rel: string }> = [
		{ id: 'agents', rel: '.agents/skills' },
		{ id: 'claude', rel: '.claude/skills' },
	];
	const rootsByName = new Map<string, SkillRoot[]>();
	const workspaceFolder = vscode.workspace.workspaceFolders?.[0];

	if (workspaceFolder) {
		const gitignoreRules = await getWorkspaceGitignoreRules(workspaceFolder);

		for (const root of skillRoots) {
			const rootUri = vscode.Uri.joinPath(workspaceFolder.uri, ...root.rel.split('/'));
			let entries: Array<[string, vscode.FileType]>;
			try {
				entries = await vscode.workspace.fs.readDirectory(rootUri);
			} catch {
				continue; // root doesn't exist — normal
			}

			const checks = entries
				.filter(([name, type]) => type === vscode.FileType.Directory && !name.startsWith('.'))
				.map(async ([name]) => {
					if (isGitignoredPath(`${root.rel}/${name}`, true, gitignoreRules)) {
						return undefined;
					}
					try {
						const manifest = vscode.Uri.joinPath(rootUri, name, 'SKILL.md');
						const stat = await vscode.workspace.fs.stat(manifest);
						return stat.type === vscode.FileType.File ? name : undefined;
					} catch {
						return undefined;
					}
				});

			for (const name of await Promise.all(checks)) {
				if (name) {
					rootsByName.set(name, [...(rootsByName.get(name) ?? []), root.id]);
				}
			}
		}
	}

	const skills: WorkspaceSkill[] = [...rootsByName.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, roots]) => ({ name, roots }));

	await webview.postMessage({
		type: 'workspace.skills',
		id: message.id,
		skills,
	});
};

export const handleWorkspaceListFiles = async (
	webview: vscode.Webview,
	message: InboundWebviewMessage,
	index: FileMentionIndex
) => {
	if (typeof message.id !== 'string') {
		return;
	}

	let list: FileMentionList;
	try {
		list = await index.list(typeof message.query === 'string' ? message.query : '');
	} catch (error) {
		console.error('Error listing workspace files:', error);
		// Not complete, so the picker asks again on the next keystroke instead of caching nothing.
		list = { files: [], complete: false };
	}

	await webview.postMessage({
		type: 'workspace.files',
		id: message.id,
		files: list.files,
		complete: list.complete,
		open: list.open,
	});
};

/**
 * Message contracts for the two process boundaries:
 *
 * - extension host ↔ webview (`webview.postMessage` / `window message` events)
 * - extension host ↔ pty-host child process (Node IPC)
 *
 * Single source of truth — both sides of each boundary import from here.
 */
import type { AgentLaunchGuardMessage } from './agent-launch-guard';
import type { ImageAttachment, FileMentionEntry, SpellIssue, WorkspaceSkill } from './prompt';
import type { VoiceProgress, VoiceState } from './voice/voice-types';

export type CliSessionStatus = 'running' | 'exited' | 'error';

export type CliSessionSnapshot = {
	id: string;
	label: string;
	commandLine: string;
	cwd: string;
	status: CliSessionStatus;
	createdAt: number;
	/**
	 * Terminal scrollback (≤240KB). Only present the first time a session is
	 * announced to the current webview — afterwards the webview maintains its
	 * own copy from incremental cli.output messages, so re-sending the full
	 * buffer on every state change would be pure overhead.
	 */
	buffer?: string;
	hasUnread: boolean;
	exitCode?: number;
	/**
	 * True from session creation until the pty emits its first real output (the
	 * "CLI Hub: starting …" preamble doesn't count). The webview shows the boot
	 * skeleton only while this holds. Host-owned so it survives the webview being
	 * rebuilt on a panel switch — the webview's own memory does not.
	 */
	awaitingFirstOutput: boolean;
	/** True for the initial Smart-mode launch — the webview shows the Smart overlay. */
	smart?: boolean;
	/** True for launcher "rules mode" — the boot skeleton lingers until rules are injected. */
	rules?: boolean;
};

export type CliAgentOption = {
	label: string;
};

export type CustomCliLaunch = {
	label: string;
	command: string;
	args: string[];
};

/** Webview → extension host. */
export type WebviewToHostMessage =
	| { type: 'openAgent'; agent: string; smart?: boolean; rules?: boolean }
	| { type: 'cli.ready' }
	| { type: 'cli.create'; agent: string; launchGuard?: AgentLaunchGuardMessage; smart?: boolean }
	| { type: 'customCli.open'; source: 'launcher' | 'panel' }
	| { type: 'cli.openTutorial' }
	| { type: 'cli.focus' }
	| { type: 'cli.input'; sessionId: string; data: string }
	| { type: 'cli.switch'; sessionId: string }
	| { type: 'cli.resize'; sessionId?: string; cols: number; rows: number }
	| { type: 'cli.close'; sessionId: string }
	| { type: 'smart.cancel'; sessionId: string }
	| { type: 'cli.voiceFinish'; enabled: boolean; lang: string }
	// silent: state sync only (scrollback rescan) — host must not ring the cue.
	| { type: 'cli.awaitingInput'; sessionId: string; awaiting: boolean; silent?: boolean }
	| { type: 'prompt.translate'; id: string; text: string; from: string; to: string }
	| { type: 'prompt.prepare'; id: string; text: string; attachments: ImageAttachment[] }
	| { type: 'prompt.spellcheck'; id: string; text: string; lang: string; strict: boolean }
	| { type: 'prompt.injectRules'; id: string; sessionId: string; text: string; marker: string; focusReporting?: boolean }
	// query: only used when the host answers with a partial list (workspace too big to send whole).
	| { type: 'workspace.listFiles'; id: string; query?: string }
	| { type: 'workspace.listSkills'; id: string }
	| { type: 'mySkills.openCreate' }
	| { type: 'voice.speak'; text: string; lang?: string; chunks?: string[] }
	| { type: 'voice.append'; chunks: string[]; lang?: string; final?: boolean; reset?: boolean }
	| { type: 'voice.checkReady'; id: string; lang: string }
	| { type: 'voice.pause' }
	| { type: 'voice.resume' }
	| { type: 'voice.stop' }
	| { type: 'voice.query' }
	| { type: 'clipboard.read'; id: string };

/** Extension host → webview. */
export type HostToWebviewMessage =
	| {
		type: 'cli.state';
		activeSessionId?: string;
		agents: CliAgentOption[];
		sessions: CliSessionSnapshot[];
	}
	| { type: 'cli.output'; sessionId: string; data: string }
	| { type: 'cli.error'; message: string }
	| { type: 'cli.visible' }
	| { type: 'cli.hidden' }
	| { type: 'cli.focusTerminal' }
	| { type: 'smart.dismiss' }
	| { type: 'prompt.translated'; id: string; text: string; provider?: string; fromCache?: boolean }
	| { type: 'prompt.translationError'; id: string; message: string }
	| { type: 'prompt.prepared'; id: string; text: string }
	| { type: 'prompt.prepareError'; id: string; message: string }
	| { type: 'prompt.spellResult'; id: string; issues: SpellIssue[] }
	| { type: 'prompt.rulesInjected'; id: string; ok: boolean }
	| { type: 'cli.rulesLoaded'; sessionId: string }
	// complete: see FileMentionList.
	| { type: 'workspace.files'; id: string; files: FileMentionEntry[]; complete: boolean; open?: string[] }
	| { type: 'workspace.skills'; id: string; skills: WorkspaceSkill[] }
	| { type: 'workspace.skillsChanged' }
	| { type: 'voice.state'; state: VoiceState; message?: string; progress?: VoiceProgress }
	| { type: 'voice.ready'; id: string; ready: boolean }
	| { type: 'clipboard.text'; id: string; text: string };

/**
 * Loosely-typed inbound view of WebviewToHostMessage. Webview messages cross
 * a serialization boundary, so host handlers validate fields before trusting
 * them instead of assuming the strict union.
 */
export type InboundWebviewMessage = {
	type?: string;
	agent?: string;
	smart?: boolean;
	rules?: boolean;
	launchGuard?: AgentLaunchGuardMessage;
	source?: string;
	id?: string;
	query?: string;
	text?: string;
	chunks?: unknown;
	final?: boolean;
	reset?: boolean;
	from?: string;
	to?: string;
	attachments?: ImageAttachment[];
	lang?: string;
	strict?: boolean;
	marker?: string;
	focusReporting?: boolean;
	sessionId?: string;
	data?: string;
	cols?: number;
	rows?: number;
	overwrite?: boolean;
	enabled?: boolean;
	awaiting?: boolean;
	silent?: boolean;
	restore?: boolean;
	extensionId?: string;
};

/** Extension host → pty-host child process (Node IPC). */
export type PtyHostCommand =
	| {
		type: 'start';
		command: string;
		args: string[];
		cwd: string;
		cols: number;
		rows: number;
		env: Record<string, string>;
	}
	| { type: 'input'; data: string }
	| { type: 'resize'; cols: number; rows: number }
	| { type: 'kill' };

/** pty-host child process → extension host (Node IPC). */
export type PtyHostEvent =
	| { type: 'ready' }
	| { type: 'output'; data: string }
	| { type: 'exit'; exitCode: number; signal?: number | string }
	| { type: 'error'; message: string };

/** Loose inbound view of PtyHostEvent (same defensive-parsing rationale). */
export type InboundPtyHostEvent = {
	type?: string;
	data?: string;
	exitCode?: number;
	signal?: number | string;
	message?: string;
};

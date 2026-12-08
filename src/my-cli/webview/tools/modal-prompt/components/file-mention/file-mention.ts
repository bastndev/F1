import fileMentionCss from './file-mention.css';
import type { FileMentionEntry, FileMentionList, FileMentionRequest } from '../../../../../shared/prompt/file-mention';
import { fuzzyMatch } from '../../../../../shared/prompt/fuzzy-match';
import { matchesShortcut } from '../../../../../../shared/keymaps/cli';
import { rememberListAliases, rememberPickedMention } from './mention-aliases';

export { resolveFileMentionAliases } from './mention-aliases';

const stylesId = 'cli-file-mention-styles';
const maxVisibleItems = 40;

// Route-group folders — "(marketing)" in Next.js — are what people navigate a
// routes tree by. Typing the start of a group's name puts it above other folder
// matches: the bonus outweighs the small edge a shorter name like "marquee"
// gets for "mar", but not a clearly better match elsewhere.
const routeGroupPattern = /^\(.+\)$/;
const routeGroupBonus = 3;

// A mention as typed so far, for Ctrl+Backspace: also a bare "@" and an unclosed @"… quote.
const partialMentionPattern = /(?<=^|\s)@(?:"[^"\n]*"?|\S*)/g;

const ensureStyles = () => {
	if (document.getElementById(stylesId)) { return; }
	const s = document.createElement('style');
	s.id = stylesId;
	s.textContent = fileMentionCss;
	document.head.append(s);
};

export function mountFileMentionPicker(
	textarea: HTMLTextAreaElement,
	container: HTMLElement,
	requestFiles: FileMentionRequest,
	signal?: AbortSignal
) {
	ensureStyles();

	// Only set while the list is on screen.
	let dropdown: HTMLElement | null = null;
	let entries: FileMentionEntry[] = [];
	let activeIndex = 0;
	let mentionStart = -1; // position of "@" in textarea
	// "@" lists files and folders; "@@" lists files only. The query starts after it.
	let triggerLength = 1;
	let currentQuery = '';
	let filterTimer: number | undefined;
	// Bumped by every open and close: an answer that lands after a newer
	// keystroke (or after the picker closed) is dropped instead of rendered.
	let renderSeq = 0;

	// The full workspace list while one "@" stays open, so typing filters locally
	// instead of asking the host per keystroke. Dropped on close so the next "@"
	// sees files created meanwhile (the host answers from memory, so it's cheap).
	// Only a complete, non-empty list is cached: a timed-out or failed fetch is
	// retried on the next keystroke instead of sticking as "No files found".
	let cachedEntries: FileMentionEntry[] | null = null;
	// Set once the host says the workspace is too big to send whole: from then
	// on each query goes to the host, which answers with its best candidates.
	let hostFilters = false;

	type FetchedList = FileMentionList & { query: string };
	let inFlight: { query: string; promise: Promise<FetchedList> } | null = null;

	// One host round-trip per distinct question: typing "@" during the mount
	// warm-up reuses that fetch instead of starting a second one.
	const fetchList = (query: string): Promise<FetchedList> => {
		// A complete list answers every query, so only send it when the host filters.
		const asked = hostFilters ? query : '';
		if (inFlight?.query === asked) { return inFlight.promise; }

		const promise = requestFiles(asked)
			.catch((): FileMentionList => ({ files: [], complete: false }))
			.then((list) => {
				rememberListAliases(list);
				hostFilters = !list.complete;
				cachedEntries = list.complete && list.files.length > 0 ? list.files : null;
				return { ...list, query: asked };
			});
		inFlight = { query: asked, promise };
		const settle = () => {
			if (inFlight?.promise === promise) { inFlight = null; }
		};
		promise.then(settle, settle);
		return promise;
	};

	// Warm the cache on mount so the first "@" opens instantly.
	void fetchList('');

	// Portal target: we append the dropdown here (instead of the small textarea wrap)
	// so it can float freely in the upper area of the whole modal without being
	// height-clipped by the input box or .prompt-modal card.
	// We use #cli-tools-modal (the full overlay) when available for maximum freedom.
	const portal = (container.closest('#cli-tools-modal') ||
	                container.closest('.prompt-modal') ||
	                document.body) as HTMLElement;

	// ── helpers ──────────────────────────────────────────────────────

	/**
	 * Position the dropdown "above" the textarea using the portal as containing block.
	 * This allows the picker to have full height freedom in the upper part of the
	 * dialog (it is no longer constrained to the height of .prompt-textarea-wrap
	 * or the prompt card itself).
	 */
	const positionDropdown = () => {
		if (!dropdown) { return; }

		const taRect = textarea.getBoundingClientRect();
		const portalRect = portal.getBoundingClientRect();

		// As wide as the prompt card and lined up with it, so long paths have room.
		// Set before measuring: the height below must be the height at this width.
		const cardRect = textarea.closest<HTMLElement>('.prompt-modal')?.getBoundingClientRect();
		if (cardRect && cardRect.width > 0) {
			dropdown.style.width = `${cardRect.width}px`;
		}

		// Measure after content is rendered so we have the real list height.
		const h = dropdown.offsetHeight || 220;

		// Place the *bottom* of the dropdown a few px above the top of the textarea,
		// relative to the portal (so it can live high up in the modal overlay).
		const dropdownWidth = dropdown.offsetWidth || 320;
		const left = cardRect && cardRect.width > 0
			? cardRect.left - portalRect.left
			: (taRect.left - portalRect.left) + (taRect.width - dropdownWidth) / 2;
		let finalTop = taRect.top - portalRect.top - h - 6;
		if (finalTop < 12) {
			finalTop = 12;
		}

		let finalLeft = left;
		const maxLeft = Math.max(0, portalRect.width - dropdownWidth - 12);
		if (finalLeft > maxLeft) {
			finalLeft = maxLeft;
		}
		if (finalLeft < 12) {
			finalLeft = 12;
		}

		Object.assign(dropdown.style, {
			position: 'absolute',
			left: `${finalLeft}px`,
			top: `${finalTop}px`,
			// Clear legacy bottom positioning from previous implementation
			bottom: '',
		});
	};

	// ── full-path hover label ────────────────────────────────────────
	// Resting on a row's folder path for a second shows the entry's full path
	// just above the row; a path too long for the label scrolls right-to-left.

	const pathTipDelayMs = 1000;
	// Scroll pace for long paths (px/s) — slow enough to read along.
	const pathTipScrollSpeed = 40;
	let pathTip: HTMLElement | null = null;
	let pathTipTimer: number | undefined;

	const hidePathTip = () => {
		window.clearTimeout(pathTipTimer);
		pathTip?.remove();
		pathTip = null;
	};

	const showPathTip = (pathEl: HTMLElement, fullPath: string) => {
		const row = pathEl.closest<HTMLElement>('.fm-item');
		if (!dropdown || !row?.isConnected) { return; }
		hidePathTip();

		const tip = document.createElement('div');
		tip.className = 'fm-path-tip';
		tip.setAttribute('role', 'tooltip');
		const viewport = document.createElement('div');
		viewport.className = 'fm-path-tip-viewport';
		const text = document.createElement('span');
		text.className = 'fm-path-tip-text';
		text.textContent = fullPath; // filesystem name: text only, never HTML
		viewport.append(text);
		tip.append(viewport);

		const dropdownRect = dropdown.getBoundingClientRect();
		tip.style.maxWidth = `${dropdownRect.width - 16}px`;
		portal.appendChild(tip);
		pathTip = tip;

		// Scroll only the part that doesn't fit; the keyframes rest 20% at each end.
		const overflow = text.offsetWidth - viewport.clientWidth;
		if (overflow > 0) {
			tip.style.setProperty('--fm-scroll-distance', `${-overflow}px`);
			tip.style.setProperty('--fm-scroll-duration', `${Math.max(3, overflow / pathTipScrollSpeed / 0.6)}s`);
			tip.classList.add('is-scrolling');
		}

		// Right edge lined up with the path it explains, just above its row —
		// below it when the row is too close to the top of the overlay.
		const portalRect = portal.getBoundingClientRect();
		const rowRect = row.getBoundingClientRect();
		const pathRect = pathEl.getBoundingClientRect();
		const tipWidth = tip.offsetWidth;
		const tipHeight = tip.offsetHeight;
		const right = Math.min(pathRect.right, dropdownRect.right - 8);
		const left = Math.max(dropdownRect.left + 8, right - tipWidth) - portalRect.left;
		let top = rowRect.top - portalRect.top - tipHeight - 2;
		if (top < 4) {
			top = rowRect.bottom - portalRect.top + 2;
		}
		Object.assign(tip.style, { left: `${left}px`, top: `${top}px` });
	};

	/**
	 * Wrap the matched characters of a name in highlight tags so the user
	 * sees *why* an entry surfaced (e.g. "test-pro" lighting up inside
	 * "test-del-projecto.ts"). Built with text nodes — names come from the
	 * filesystem and must never be parsed as HTML.
	 */
	const buildNameSpan = (name: string, positions: number[]): HTMLSpanElement => {
		const span = document.createElement('span');
		span.className = 'fm-name';

		let cursor = 0;
		for (let i = 0; i < positions.length; ) {
			// Coalesce consecutive positions into one highlight run.
			let runEnd = i;
			while (runEnd + 1 < positions.length && positions[runEnd + 1] === positions[runEnd] + 1) {
				runEnd++;
			}
			const start = positions[i];
			const end = positions[runEnd] + 1;

			if (start > cursor) {
				span.append(name.slice(cursor, start));
			}
			const mark = document.createElement('b');
			mark.className = 'fm-match';
			mark.textContent = name.slice(start, end);
			span.append(mark);

			cursor = end;
			i = runEnd + 1;
		}
		if (cursor < name.length) {
			span.append(name.slice(cursor));
		}

		return span;
	};

	const renderItems = (items: FileMentionEntry[], filter: string) => {
		if (!dropdown) { return; }
		const list = dropdown.querySelector<HTMLElement>('.fm-list');
		if (!list) { return; }
		hidePathTip(); // its row is about to be replaced

		// Fuzzy subsequence ranking (quick-open style): "test-pro" matches
		// "test-del-projecto.ts". Entries split into tiers — name matches (tier 1)
		// always outrank path-only matches (tier 0). Within each tier, folders come
		// before files (the explorer "folders first" rule), then by relevance, then
		// alphabetical. Grouping by tier first is what keeps a weakly path-matched
		// folder from leapfrogging a strong file name match. "@@" drops folders.
		// A "(group)" folder whose name you start typing gets routeGroupBonus.
		const query = filter.trim();
		const allowVscode = query.startsWith('.');

		type ScoredEntry = { entry: FileMentionEntry; score: number; namePositions: number[]; tier: number };

		const filesOnly = triggerLength === 2;

		const scoreEntry = (entry: FileMentionEntry): ScoredEntry | undefined => {
			if (filesOnly && entry.isDirectory) {
				return undefined;
			}
			if (!allowVscode && isVscodePath(entry.path)) {
				return undefined;
			}
			if (!query) {
				return { entry, score: 0, namePositions: [], tier: 0 };
			}
			const nameMatch = fuzzyMatch(query, entry.name);
			if (nameMatch) {
				// Match starting at "(" or at the first letter inside it.
				const isRouteGroupStart = entry.isDirectory && nameMatch.positions[0] <= 1 && routeGroupPattern.test(entry.name);
				const score = nameMatch.score + (isRouteGroupStart ? routeGroupBonus : 0);
				return { entry, score, namePositions: nameMatch.positions, tier: 1 };
			}
			const displayPathMatch = entry.displayPath ? fuzzyMatch(query, entry.displayPath) : undefined;
			if (displayPathMatch) {
				return { entry, score: displayPathMatch.score, namePositions: [], tier: 0 };
			}
			const pathMatch = fuzzyMatch(query, entry.path);
			if (pathMatch) {
				return { entry, score: pathMatch.score, namePositions: [], tier: 0 };
			}
			return undefined;
		};

		const scored = items
			.map(scoreEntry)
			.filter((s): s is ScoredEntry => s !== undefined)
			.sort((a, b) => {
				// 1) Name matches above path-only matches.
				if (a.tier !== b.tier) { return b.tier - a.tier; }
				// 2) Within a tier, folders before files.
				if (a.entry.isDirectory !== b.entry.isDirectory) { return a.entry.isDirectory ? -1 : 1; }
				// 3) Then by fuzzy relevance, then alphabetical.
				if (a.score !== b.score) { return b.score - a.score; }
				return a.entry.name.localeCompare(b.entry.name);
			});

		const visible = scored.slice(0, maxVisibleItems);
		entries = visible.map((s) => s.entry);
		activeIndex = 0;

		if (visible.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'fm-empty';
			empty.textContent = 'No files found';
			list.replaceChildren(empty);
			return;
		}

		// Build every row off-DOM, then swap it in with a single mutation.
		const frag = document.createDocumentFragment();
		visible.forEach(({ entry, namePositions }, i) => {
			const item = document.createElement('div');
			item.className = 'fm-item' + (i === 0 ? ' active' : '');
			item.dataset.index = String(i);
			item.setAttribute('role', 'option');
			item.setAttribute('aria-selected', i === 0 ? 'true' : 'false');

			const iconEl = document.createElement('span');
			iconEl.className = `fm-icon ${entry.isDirectory ? 'folder' : 'file'}`;
			iconEl.textContent = entry.isDirectory ? '📁' : '📄';
			iconEl.setAttribute('aria-hidden', 'true'); // decorative emoji

			// Show the real parent path for disambiguation; the inserted token
			// stays compact via displayPath.
			const dir = entry.path.includes('/')
				? entry.path.slice(0, entry.path.lastIndexOf('/')) || '.'
				: '.';
			const pathEl = document.createElement('span');
			pathEl.className = 'fm-path';
			pathEl.textContent = dir;
			const fullPath = entry.isDirectory && !entry.path.endsWith('/') ? `${entry.path}/` : entry.path;
			pathEl.addEventListener('mouseenter', () => {
				window.clearTimeout(pathTipTimer);
				pathTipTimer = window.setTimeout(() => showPathTip(pathEl, fullPath), pathTipDelayMs);
			});
			pathEl.addEventListener('mouseleave', hidePathTip);

			item.append(iconEl, buildNameSpan(entry.name, namePositions), pathEl);

			item.addEventListener('mousedown', (e) => {
				e.preventDefault();
				selectEntry(entry);
			});

			frag.appendChild(item);
		});
		list.replaceChildren(frag);
	};

	const isVscodePath = (entryPath: string): boolean => {
		return entryPath === '.vscode' || entryPath.startsWith('.vscode/');
	};

	const updateActive = () => {
		if (!dropdown) { return; }
		dropdown.querySelectorAll('.fm-item').forEach((el, i) => {
			const isActive = i === activeIndex;
			el.classList.toggle('active', isActive);
			el.setAttribute('aria-selected', isActive ? 'true' : 'false');
			if (isActive) {
				(el as HTMLElement).scrollIntoView({ block: 'nearest' });
			}
		});
	};

	const selectEntry = (entry: FileMentionEntry) => {
		// Replace "@query" in textarea with a compact "@~/name " alias.
		// The real workspace-relative path is pinned in mention-aliases and
		// restored just before sending to the CLI.
		const before = textarea.value.slice(0, mentionStart);
		const after = textarea.value.slice(mentionStart + triggerLength + currentQuery.length);
		const insert = `${rememberPickedMention(entry)} `;
		const newValue = before + insert + after;
		const pos = before.length + insert.length;

		// Close first to avoid re-triggering the input handler during dispatch
		closeDropdown();

		textarea.value = newValue;
		textarea.setSelectionRange(pos, pos);
		textarea.focus();
		textarea.dispatchEvent(new Event('input', { bubbles: true }));
	};

	// Forget the pending "@" without touching the list on screen or the cache.
	const cancelPending = () => {
		window.clearTimeout(filterTimer);
		renderSeq++;
		mentionStart = -1;
		triggerLength = 1;
		currentQuery = '';
	};

	const closeDropdown = () => {
		cancelPending();
		hidePathTip();
		dropdown?.remove();
		dropdown = null;
		document.removeEventListener('click', onOutsideClick);
		// Drop the cache so the *next* "@" trigger refetches from the host. This
		// is what makes folders/files created while the prompt stays open show up.
		// During a single open session (typing/filtering after "@") the cache still
		// serves every keystroke, so we never re-hit the host mid-query.
		cachedEntries = null;
	};

	const onOutsideClick = (e: MouseEvent) => {
		if (dropdown && !dropdown.contains(e.target as Node) && e.target !== textarea) {
			closeDropdown();
		}
	};

	// Close the dropdown (its document click listener with it) if the prompt
	// panel unmounts while it is open — the portal outlives the textarea.
	signal?.addEventListener('abort', () => closeDropdown());

	const openDropdown = async () => {
		const seq = ++renderSeq;

		let available = cachedEntries;
		if (!available) {
			let list = await fetchList(currentQuery);
			// The first answer can reveal that the workspace is too big to send
			// whole: ask again, this time with the query.
			if (seq === renderSeq && !list.complete && hostFilters && list.query !== currentQuery) {
				list = await fetchList(currentQuery);
			}
			available = list.files;
		}

		// The picker closed, or a newer keystroke already asked for something else.
		if (seq !== renderSeq || mentionStart < 0) { return; }

		const isFirstCreation = !dropdown;
		if (!dropdown) {
			dropdown = document.createElement('div');
			dropdown.className = 'fm-dropdown';
			dropdown.innerHTML = `
				<div class="fm-list" role="listbox" aria-label="File and folder suggestions"></div>
			`;
			// Scrolling (wheel or arrow keys) slides the row out from under its label.
			dropdown.querySelector('.fm-list')?.addEventListener('scroll', hidePathTip);
		}

		renderItems(available, currentQuery);

		if (isFirstCreation) {
			// Append *after* we have real content (and thus real height).
			// No empty unpositioned box flashes during the initial fetch.
			// Append to portal so the tall list can live freely above the prompt card.
			portal.appendChild(dropdown);
			document.addEventListener('click', onOutsideClick);
		}

		// Always (re)position after render because:
		// - list height depends on filter results
		// - textarea may have grown
		// This uses the portal for absolute coords so the picker is not clipped
		// by the small .prompt-textarea-wrap or the modal card height.
		positionDropdown();
	};

	// ── Textarea listeners ───────────────────────────────────────────

	/**
	 * Ctrl+Backspace while the caret is right after an @mention:
	 * deletes the whole token — '@' included — in one press (the
	 * trailing space too, when present), leaving no orphan '@'.
	 * Returns true if it handled the event (caller should return early).
	 */
	const handleMentionCtrlBackspace = (e: KeyboardEvent): boolean => {
		if (!e.ctrlKey || e.key !== 'Backspace') { return false; }

		const caret = textarea.selectionStart ?? 0;
		const selEnd = textarea.selectionEnd ?? 0;

		// Only act when nothing is selected and caret is not at the very start
		if (caret !== selEnd || caret === 0) { return false; }

		const value = textarea.value;

		// selectEntry appends a trailing space after the path ("@path ").
		// If the caret is sitting right after that space, skip it before looking
		// for the token so '@' is reached in one Ctrl+Backspace press.
		// We also extend the delete range to consume that trailing space.
		let scanFrom = caret;
		if (scanFrom > 0 && value[scanFrom - 1] === ' ') {
			scanFrom -= 1;
		}

		// Find the mention the caret sits in or right after. Matched as whole
		// tokens (not by scanning back to whitespace) so a quoted
		// @"~/my notes.md" goes in one press too.
		let atPos = -1;
		for (const match of value.matchAll(partialMentionPattern)) {
			const start = match.index ?? 0;
			if (start >= scanFrom) { break; }
			if (scanFrom <= start + match[0].length) {
				atPos = start;
				break;
			}
		}

		if (atPos === -1) { return false; }

		// Delete the whole mention — '@' included — from its start up to the
		// original caret (the trailing space too, when present) in one press.
		e.preventDefault();
		e.stopPropagation();
		const newValue = value.slice(0, atPos) + value.slice(caret);
		textarea.value = newValue;
		const newPos = atPos;
		textarea.setSelectionRange(newPos, newPos);
		textarea.dispatchEvent(new Event('input', { bubbles: true }));
		return true;
	};

	textarea.addEventListener('keydown', (e) => {
		// Ctrl+Backspace on an @mention → erase the path, keep '@'
		// Must run BEFORE the dropdown guard so it works even when dropdown is closed.
		if (handleMentionCtrlBackspace(e)) { return; }

		if (!dropdown) { return; }
		if (e.key === 'ArrowDown') { e.preventDefault(); if (entries.length) { activeIndex = (activeIndex + 1) % entries.length; updateActive(); } }
		if (e.key === 'ArrowUp')   { e.preventDefault(); if (entries.length) { activeIndex = (activeIndex + entries.length - 1) % entries.length; updateActive(); } }
		if (matchesShortcut(e, 'sendPrompt')) { /* let send shortcut handle */ return; }
		if (e.key === 'Enter')  { e.preventDefault(); if (entries[activeIndex]) { selectEntry(entries[activeIndex]); } }
		if (e.key === 'Escape') {
			e.stopPropagation();
			// Clean up only an accidental, bare "@" / "@@": caret right after it,
			// nothing typed yet, no selection. Any query or surrounding text is left intact.
			const at = mentionStart;
			const length = triggerLength;
			const isBareTrigger =
				at >= 0 &&
				textarea.value.slice(at, at + length) === '@'.repeat(length) &&
				textarea.selectionStart === at + length &&
				textarea.selectionStart === textarea.selectionEnd;
			closeDropdown();
			if (isBareTrigger) {
				const value = textarea.value;
				textarea.value = value.slice(0, at) + value.slice(at + length);
				textarea.setSelectionRange(at, at);
				textarea.dispatchEvent(new Event('input', { bubbles: true }));
			}
		}
		if (e.key === 'Tab')    { e.preventDefault(); if (entries[activeIndex]) { selectEntry(entries[activeIndex]); } }
	});

	textarea.addEventListener('input', () => {
		const value = textarea.value;
		const caret = textarea.selectionStart ?? 0;

		// Scan backwards from caret to the trigger: "@" (or "@@" for files only)
		// at the start or right after whitespace.
		const isTriggerStart = (i: number) => i === 0 || /\s/.test(value[i - 1]);
		let atPos = -1;
		let atLength = 1;
		for (let i = caret - 1; i >= 0; i--) {
			const ch = value[i];
			if (ch === '@') {
				if (isTriggerStart(i)) {
					atPos = i;
				} else if (value[i - 1] === '@' && isTriggerStart(i - 1)) {
					atPos = i - 1;
					atLength = 2;
				}
				break;
			}
			// If we hit a space before "@", stop
			if (/\s/.test(ch)) { break; }
		}

		if (atPos === -1) {
			// Also when the list never showed: a fetch still in flight must not
			// pop it open after the "@" is gone.
			if (dropdown) { closeDropdown(); } else { cancelPending(); }
			return;
		}

		mentionStart = atPos;
		triggerLength = atLength;
		currentQuery = value.slice(atPos + atLength, caret);
		window.clearTimeout(filterTimer);
		filterTimer = window.setTimeout(() => {
			void openDropdown();
		}, 50);
	});
}

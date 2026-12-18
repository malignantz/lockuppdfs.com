<script lang="ts">
	import { tick } from 'svelte';
	import { copyLog, logText } from './diag-log';

	/** A quiet "Copy log" link: copies the in-memory diagnostic log, or shows it to select by hand. */
	interface Props {
		label?: string;
	}
	let { label = 'Copy log' }: Props = $props();

	let mode = $state<'idle' | 'copied' | 'shown'>('idle');
	let text = $state('');
	let area = $state<HTMLTextAreaElement>();
	let timer: ReturnType<typeof setTimeout> | undefined;

	async function run() {
		if (await copyLog()) {
			mode = 'copied';
			clearTimeout(timer);
			timer = setTimeout(() => (mode = 'idle'), 2500);
			return;
		}
		// Clipboard blocked: show the text, selected, so it can be copied by hand.
		text = logText();
		mode = 'shown';
		await tick();
		area?.select();
	}
</script>

<span class="copy-log">
	<button type="button" class="link" onclick={run}>{label}</button>
	{#if mode === 'copied'}<span class="done" role="status">Copied</span>{/if}
</span>
{#if mode === 'shown'}
	<label class="shown">
		<span class="caption">Copying was blocked here. Select the log below and copy it.</span>
		<textarea bind:this={area} readonly rows="6" value={text}></textarea>
	</label>
{/if}

<style>
	.copy-log {
		display: inline-flex;
		align-items: center;
		gap: var(--s-2);
		font-size: var(--text-caption);
	}

	.link {
		min-height: 32px;
		padding: 2px 4px;
		border-radius: var(--radius-control);
		color: var(--ink-soft);
		font-size: inherit;
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	.link:hover {
		color: var(--ink);
	}

	.done {
		color: var(--ink-soft);
	}

	.shown {
		display: grid;
		gap: var(--s-1);
		margin-top: var(--s-2);
	}

	.caption {
		font-size: var(--text-caption);
		color: var(--ink-soft);
	}

	textarea {
		width: 100%;
		font: inherit;
		font-size: var(--text-caption);
		font-family: var(--font-mono, ui-monospace, monospace);
	}
</style>

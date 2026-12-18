<script lang="ts">
	/**
	 * Holds the camera input for "Scan a document" and, after the first photo, the scan
	 * session (loaded on demand). Mounted once by the workspace on devices that can scan.
	 */
	import type { Component } from 'svelte';
	import { registerCapture } from './scan.svelte';

	interface Props {
		/** The finished pages, one JPEG file each, in order. */
		ondone: (files: File[]) => void;
	}

	let { ondone }: Props = $props();

	let Session: Component<{ first: File; ondone: (files: File[]) => void; onclose: () => void }> | null = $state(null);
	let first: File | null = $state(null);
	let holder: HTMLDivElement | undefined = $state();

	// The camera input exists only while the camera is open, so the page's own file
	// pickers stay its only file inputs the rest of the time.
	function open() {
		if (!holder || first) return;
		holder.replaceChildren();
		const input = document.createElement('input');
		input.type = 'file';
		input.accept = 'image/*';
		input.setAttribute('capture', 'environment');
		input.className = 'visually-hidden';
		input.tabIndex = -1;
		input.setAttribute('aria-hidden', 'true');
		input.dataset.testid = 'scan-capture';
		input.addEventListener('change', () => {
			const file = input.files?.[0];
			input.remove();
			if (file) void start(file);
		});
		input.addEventListener('cancel', () => input.remove());
		holder.append(input);
		input.click();
	}

	$effect(() => {
		registerCapture(open);
		return () => registerCapture(null);
	});

	async function start(file: File) {
		if (first) return;
		Session ??= (await import('./ScanSession.svelte')).default;
		first = file;
	}

	function close() {
		first = null;
	}
</script>

<div bind:this={holder} class="visually-hidden"></div>

{#if Session && first}
	<Session
		{first}
		ondone={(files) => {
			close();
			ondone(files);
		}}
		onclose={close}
	/>
{/if}

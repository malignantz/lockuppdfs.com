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

	let input: HTMLInputElement | undefined = $state();
	let Session: Component<{ first: File; ondone: (files: File[]) => void; onclose: () => void }> | null = $state(null);
	let first: File | null = $state(null);

	$effect(() => {
		registerCapture(input ?? null);
		return () => registerCapture(null);
	});

	async function onchange() {
		const file = input?.files?.[0];
		if (input) input.value = '';
		if (!file || first) return;
		Session ??= (await import('./ScanSession.svelte')).default;
		first = file;
	}

	function close() {
		first = null;
	}
</script>

<input
	bind:this={input}
	class="visually-hidden"
	type="file"
	accept="image/*"
	capture="environment"
	tabindex="-1"
	aria-hidden="true"
	data-testid="scan-capture"
	{onchange}
/>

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

import type { HandleClientError } from '@sveltejs/kit/hooks';
import { version } from '$app/env';
import { describeError } from '#lib/ui/error-report.ts';
import { installDiagnostics } from '#lib/ui/diag-log.ts';
import { SITE_ID } from '#lib/site/site.ts';

// The in-memory diagnostic log ("Copy log"): console warnings and errors, uncaught errors.
installDiagnostics({ version, site: SITE_ID });

/**
 * SvelteKit replaces a thrown error with `{ message: 'Internal Error' }` before
 * error boundaries see it. Keep the real error alongside, so the app can show it.
 */
export const handleError: HandleClientError = ({ error }) => {
	console.error(error);
	return { detail: describeError(error) };
};

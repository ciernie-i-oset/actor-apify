/**
 * Logger: Apify `log` gdy dostępne, inaczej console (lokalny worker bez pakietu apify).
 */
function consoleLog() {
	return {
		info: (...args) => console.log('[INFO]', ...args),
		warning: (...args) => console.warn('[WARN]', ...args),
		error: (...args) => console.error('[ERROR]', ...args),
		debug: (...args) => console.debug('[DEBUG]', ...args),
	};
}

export async function loadApify() {
	try {
		return await import('apify');
	} catch {
		return null;
	}
}

export async function createLog() {
	const apify = await loadApify();
	return apify?.log ?? consoleLog();
}

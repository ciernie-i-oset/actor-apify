/**
 * Auchan PL catalog → Apify dataset.
 * WAF blokuje goły fetch z datacenter — używamy Playwright i wołamy API w kontekście przeglądarki.
 * Po ~100+ szybkich requestach WAF zwraca 405 + Human Verification — stąd opóźnienia i retry sesji.
 */
import { Actor, log } from 'apify';
import { chromium } from 'playwright';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const maxProducts = Number(input.maxProducts ?? 1000);
/** Domyślnie: Artykuły spożywcze. */
const category = String(input.category ?? 'e51e31a6-433c-49ce-8080-0d9e9c15e4d9');
const delayMs = Math.max(0, Number(input.requestDelayMs ?? 500));
const pageDelayMs = Math.max(0, Number(input.pageDelayMs ?? 2500));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({
	headless: true,
	args: ['--disable-blink-features=AutomationControlled'],
});

async function newPage() {
	const p = await browser.newPage({
		locale: 'pl-PL',
		userAgent:
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
	});
	return p;
}

let page = await newPage();

function isTransientNavError(err) {
	const msg = String(err?.message ?? err ?? '');
	return /ERR_NETWORK_CHANGED|ERR_CONNECTION_|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|Timeout|net::ERR_/i.test(msg);
}

async function warmSession({ maxAttempts = 5 } = {}) {
	let lastErr = null;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			log.info(`Open Auchan homepage (WAF / cookies)${attempt > 1 ? ` attempt ${attempt}/${maxAttempts}` : ''}`);
			await page.goto('https://zakupy.auchan.pl/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
			try {
				const accept = page.getByRole('button', { name: /Akceptuję wszystkie/i });
				if (await accept.isVisible({ timeout: 5000 })) {
					await accept.click({ timeout: 5000 });
				}
			} catch {
				/* banner optional */
			}
			await sleep(800);
			return;
		} catch (err) {
			lastErr = err;
			if (!isTransientNavError(err) || attempt === maxAttempts) break;
			const wait = Math.min(20_000, 1500 * 2 ** (attempt - 1));
			log.warning(`Navigation failed (${err.message}) — retry in ${wait}ms`);
			try {
				await page.close();
			} catch {
				/* ignore */
			}
			page = await newPage();
			await sleep(wait);
		}
	}
	throw lastErr;
}

function isWafBlock(status, body) {
	if (status === 403 || status === 405 || status === 429) return true;
	const s = String(body ?? '');
	return /Human Verification|aws.?waf|captcha|Access Denied|empty body|invalid json/i.test(s);
}

async function fetchListingPage(pageToken) {
	return page.evaluate(
		async ({ categoryId, token }) => {
			const url = new URL('https://zakupy.auchan.pl/api/webproductpagews/v6/product-pages');
			url.searchParams.set('maxPageSize', '40');
			url.searchParams.set('maxProductsToDecorate', '40');
			url.searchParams.set('includeAdditionalPageInfo', token ? 'false' : 'true');
			url.searchParams.set('category', categoryId);
			url.searchParams.append('tag', 'web');
			url.searchParams.append('tag', 'category-item');
			if (token) url.searchParams.set('pageToken', token);

			const res = await fetch(url.toString(), {
				headers: { Accept: 'application/json' },
			});
			const text = await res.text();
			const snippet = text.slice(0, 300);
			if (!res.ok) {
				return { ok: false, status: res.status, body: snippet };
			}
			if (!text || !text.trim()) {
				return { ok: false, status: res.status || 0, body: 'empty body' };
			}
			if (/^\s*</.test(text) || /Human Verification/i.test(text)) {
				return { ok: false, status: res.status || 405, body: snippet };
			}
			let data;
			try {
				data = JSON.parse(text);
			} catch (err) {
				return {
					ok: false,
					status: res.status || 0,
					body: `invalid json: ${String(err?.message || err)}; ${snippet}`,
				};
			}
			const items = [];
			for (const group of data.productGroups ?? []) {
				const list = group.decoratedProducts ?? group.products ?? [];
				for (const row of list) {
					const p = row.product ?? row;
					if (!p?.name) continue;
					const priceRaw = p.promoPrice?.amount ?? p.price?.amount ?? null;
					const categoryPath = Array.isArray(p.categoryPath)
						? p.categoryPath.filter(Boolean).map(String)
						: [];
					const categoryName = categoryPath[1] || categoryPath[0] || null;
					items.push({
						ean: null,
						name: String(p.name),
						price: priceRaw == null ? null : Number(priceRaw),
						vatRate: 5,
						externalId: String(p.retailerProductId ?? p.productId ?? ''),
						brand: p.brand ? String(p.brand) : null,
						categoryPath,
						category: categoryName,
					});
				}
			}
			return {
				ok: true,
				items,
				nextPageToken: data.metadata?.nextPageToken ?? null,
			};
		},
		{ categoryId: category, token: pageToken },
	);
}

async function fetchListingWithRetry(pageToken, { maxAttempts = 4 } = {}) {
	let last = null;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		last = await fetchListingPage(pageToken);
		if (last.ok) return last;
		if (!isWafBlock(last.status, last.body)) {
			throw new Error(`Auchan API HTTP ${last.status}: ${last.body}`);
		}
		const wait = Math.min(30_000, 2000 * 2 ** (attempt - 1));
		log.warning(`WAF/block HTTP ${last.status} on listing — refresh session (attempt ${attempt}/${maxAttempts}, wait ${wait}ms)`);
		await warmSession();
		await sleep(wait);
	}
	return last;
}

Actor.on('aborting', async () => {
	log.warning('Aborting — closing browser');
	try {
		await browser.close();
	} catch {
		/* ignore */
	}
	await Actor.exit();
});

try {
	await warmSession();

	let collected = 0;
	let pageToken = null;
	let pages = 0;

	log.info('Start Auchan catalog fetch', { maxProducts, category, delayMs, pageDelayMs });

	while (collected < maxProducts && pages < 200) {
		const result = await fetchListingWithRetry(pageToken);
		if (!result.ok) {
			log.error(`Giving up on listing after WAF retries (HTTP ${result.status}). Keeping ${collected} already pushed.`);
			break;
		}
		if (!result.items.length) {
			log.warning('Empty page — stop');
			break;
		}

		const batch = [];
		for (const item of result.items) {
			batch.push(item);
			collected += 1;
			if (collected >= maxProducts) break;
		}

		// EAN jest tylko na karcie produktu (BOP), nie w listingu.
		const withEan = await page.evaluate(
			async ({ rows, delay }) => {
				const wait = (ms) => new Promise((r) => setTimeout(r, ms));
				const out = [];
				for (const item of rows) {
					let ean = null;
					let blocked = false;
					if (item.externalId) {
						try {
							const res = await fetch(
								`/api/webproductpagews/v5/products/bop?retailerProductId=${encodeURIComponent(item.externalId)}`,
								{ headers: { Accept: 'application/json' } },
							);
							const text = await res.text();
							if (
								!res.ok &&
								(res.status === 403 ||
									res.status === 405 ||
									res.status === 429 ||
									/Human Verification/i.test(text))
							) {
								blocked = true;
								out.push({ ...item, ean: null, _waf: true });
								continue;
							}
							if (res.ok && text && text.trim() && !/^\s*</.test(text)) {
								let data;
								try {
									data = JSON.parse(text);
								} catch {
									out.push({ ...item, ean: null, _waf: true });
									if (delay > 0) await wait(delay);
									continue;
								}
								const fields = data?.bopData?.fields ?? [];
								for (const field of fields) {
									const title = String(field.title ?? field.name ?? '');
									const content = String(field.content ?? '');
									if (/ean|gtin/i.test(title) || /Kod EAN/i.test(content)) {
										const match = content.replace(/<[^>]+>/g, ' ').match(/\b(\d{14}|\d{13}|\d{8})\b/);
										if (match) {
											ean = match[1];
											break;
										}
									}
								}
								if (!ean) {
									const blob = JSON.stringify(data?.bopData ?? data?.product ?? {});
									const match =
										blob.match(/Kod EAN[^0-9]{0,80}(\d{14}|\d{13}|\d{8})/i) ||
										blob.match(/"ean"\s*:\s*"?(\d{14}|\d{13}|\d{8})"?/i);
									if (match) ean = match[1];
									if (!ean) {
										const digits = blob.match(/\b(\d{13})\b/);
										if (digits) ean = digits[1];
									}
								}
								if (
									(!item.category || !item.categoryPath?.length) &&
									Array.isArray(data?.product?.categoryPath)
								) {
									const categoryPath = data.product.categoryPath.filter(Boolean).map(String);
									item.categoryPath = categoryPath;
									item.category = categoryPath[1] || categoryPath[0] || item.category || null;
								}
							}
						} catch {
							/* zostaw ean null */
						}
					}
					out.push({ ...item, ean, _waf: blocked });
					if (delay > 0) await wait(delay);
				}
				return out;
			},
			{ rows: batch, delay: delayMs },
		);

		const wafHits = withEan.filter((i) => i._waf).length;
		if (wafHits > 0) {
			log.warning(`WAF during BOP on ${wafHits}/${withEan.length} — refreshing session`);
			await warmSession();
			await sleep(3000);
		}

		for (const item of withEan) {
			const { _waf, ...clean } = item;
			await Actor.pushData(clean);
		}
		log.info(`EAN filled ${withEan.filter((i) => i.ean).length}/${withEan.length}`);

		pages += 1;
		log.info(`Collected ${collected}/${maxProducts} (page ${pages})`);
		pageToken = result.nextPageToken;
		if (!pageToken) {
			log.info('No nextPageToken — done');
			break;
		}
		if (pageDelayMs > 0) await sleep(pageDelayMs);
	}

	log.info(`Done. Pushed ${collected} products.`);
} finally {
	await browser.close();
}

await Actor.exit();

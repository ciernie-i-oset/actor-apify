/**
 * Auchan PL catalog → Apify dataset.
 * WAF blokuje goły fetch z datacenter — Playwright + API w kontekście przeglądarki.
 *
 * Ważne: BOP (EAN) pali sesję. Dlatego:
 * 1) najpierw sam listing (mało requestów → da się zaciągnąć tysiące),
 * 2) dopiero potem wolne EAN z cooldownami.
 */
import { Actor, log } from 'apify';
import { chromium } from 'playwright';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const mode =
	String(input.mode ?? '').trim() ||
	(Array.isArray(input.items) && input.items.length ? 'cartFill' : 'catalog');

if (mode === 'cartFill') {
	const { runCartFill } = await import('./cartFill.js');
	await runCartFill(input);
	await Actor.exit();
	// exit kończy proces — katalog poniżej tylko dla mode=catalog
}

const maxProducts = Number(input.maxProducts ?? 1000);
/** Domyślnie: Artykuły spożywcze. */
const category = String(input.category ?? 'e51e31a6-433c-49ce-8080-0d9e9c15e4d9');
/** Wybrane retailerProductId z URL (np. 00638451) — pomija listing kategorii. */
const productIds = Array.isArray(input.productIds)
	? [...new Set(input.productIds.map((id) => String(id).trim()).filter(Boolean))]
	: [];
const enrichEan = input.enrichEan !== false;
const delayMs = Math.max(0, Number(input.requestDelayMs ?? 800));
const pageDelayMs = Math.max(0, Number(input.pageDelayMs ?? 2000));
const coolDownEvery = Math.max(1, Number(input.coolDownEvery ?? 25));
const coolDownMs = Math.max(0, Number(input.coolDownMs ?? 20_000));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({
	headless: true,
	args: ['--disable-blink-features=AutomationControlled'],
});

async function newPage() {
	return browser.newPage({
		locale: 'pl-PL',
		userAgent:
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
	});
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

function parseEanFromBop(data) {
	let ean = null;
	const fields = data?.bopData?.fields ?? [];
	for (const field of fields) {
		const title = String(field.title ?? field.name ?? '');
		const content = String(field.content ?? '');
		if (/ean|gtin/i.test(title) || /Kod EAN/i.test(content)) {
			const match = content.replace(/<[^>]+>/g, ' ').match(/\b(\d{14}|\d{13}|\d{8})\b/);
			if (match) return match[1];
		}
	}
	const blob = JSON.stringify(data?.bopData ?? data?.product ?? {});
	const match =
		blob.match(/Kod EAN[^0-9]{0,80}(\d{14}|\d{13}|\d{8})/i) ||
		blob.match(/"ean"\s*:\s*"?(\d{14}|\d{13}|\d{8})"?/i);
	if (match) ean = match[1];
	if (!ean) {
		const digits = blob.match(/\b(\d{13})\b/);
		if (digits) ean = digits[1];
	}
	return ean;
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

async function fetchListingWithRetry(pageToken, { maxAttempts = 8 } = {}) {
	let last = null;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		last = await fetchListingPage(pageToken);
		if (last.ok) return last;
		if (!isWafBlock(last.status, last.body)) {
			throw new Error(`Auchan API HTTP ${last.status}: ${last.body}`);
		}
		const wait = Math.min(90_000, 5000 * 2 ** (attempt - 1));
		log.warning(`WAF/block HTTP ${last.status} on listing — refresh session (attempt ${attempt}/${maxAttempts}, wait ${wait}ms)`);
		await warmSession();
		await sleep(wait);
	}
	return last;
}

/** Jedno BOP w kontekście przeglądarki — wynik: { ean, waf, categoryPath?, category? } */
async function fetchOneBop(externalId) {
	return page.evaluate(async (id) => {
		try {
			const res = await fetch(
				`/api/webproductpagews/v5/products/bop?retailerProductId=${encodeURIComponent(id)}`,
				{ headers: { Accept: 'application/json' } },
			);
			const text = await res.text();
			if (
				!res.ok &&
				(res.status === 403 || res.status === 405 || res.status === 429 || /Human Verification/i.test(text))
			) {
				return { waf: true, ean: null };
			}
			if (!res.ok || !text?.trim() || /^\s*</.test(text) || /Human Verification/i.test(text)) {
				return { waf: true, ean: null };
			}
			let data;
			try {
				data = JSON.parse(text);
			} catch {
				return { waf: true, ean: null };
			}
			return { waf: false, data };
		} catch {
			return { waf: false, ean: null };
		}
	}, externalId);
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

function itemFromBopData(externalId, data) {
	const p = data?.product ?? {};
	const categoryPath = Array.isArray(p.categoryPath) ? p.categoryPath.filter(Boolean).map(String) : [];
	const priceRaw = p.promoPrice?.amount ?? p.price?.amount ?? null;
	return {
		ean: parseEanFromBop(data),
		name: p.name ? String(p.name) : null,
		price: priceRaw == null ? null : Number(priceRaw),
		vatRate: 5,
		externalId: String(externalId),
		brand: p.brand ? String(p.brand) : null,
		categoryPath,
		category: categoryPath[1] || categoryPath[0] || null,
	};
}

async function enrichAndPush(catalog) {
	if (!catalog.length) return 0;
	log.info('EAN from BOP', { count: catalog.length, delayMs, coolDownEvery, coolDownMs });
	await warmSession();
	await sleep(2000);

	let filled = 0;
	let sinceCoolDown = 0;
	let consecutiveWaf = 0;

	for (let i = 0; i < catalog.length; i++) {
		const item = catalog[i];
		if (!item.externalId) {
			await Actor.pushData(item);
			continue;
		}

		const applyBop = (data) => {
			const enriched = itemFromBopData(item.externalId, data);
			item.ean = enriched.ean ?? item.ean;
			if (enriched.name) item.name = enriched.name;
			if (enriched.price != null) item.price = enriched.price;
			if (enriched.brand) item.brand = enriched.brand;
			if (enriched.categoryPath?.length) {
				item.categoryPath = enriched.categoryPath;
				item.category = enriched.category;
			}
			if (item.ean) filled += 1;
		};

		const result = await fetchOneBop(item.externalId);
		if (result.waf) {
			consecutiveWaf += 1;
			const pause = Math.min(120_000, coolDownMs * Math.max(1, consecutiveWaf));
			log.warning(`WAF on BOP #${i + 1}/${catalog.length} — cool down ${pause}ms (streak ${consecutiveWaf})`);
			await warmSession();
			await sleep(pause);
			const retry = await fetchOneBop(item.externalId);
			if (retry.waf) {
				log.warning(`BOP still blocked for ${item.externalId} — leave ean null`);
				consecutiveWaf += 1;
			} else if (retry.data) {
				consecutiveWaf = 0;
				applyBop(retry.data);
			}
		} else if (result.data) {
			consecutiveWaf = 0;
			applyBop(result.data);
		}

		await Actor.pushData(item);

		sinceCoolDown += 1;
		if (sinceCoolDown >= coolDownEvery) {
			log.info(`Cool-down after ${coolDownEvery} BOP calls (${filled} EAN so far)`);
			await warmSession();
			await sleep(coolDownMs);
			sinceCoolDown = 0;
		} else if (delayMs > 0) {
			await sleep(delayMs);
		}

		if ((i + 1) % 50 === 0) {
			log.info(`BOP progress ${i + 1}/${catalog.length}, EAN filled ${filled}`);
		}
	}
	log.info(`BOP done: EAN filled ${filled}/${catalog.length}`);
	return filled;
}

try {
	await warmSession();

	const catalog = [];

	if (productIds.length) {
		log.info('Selected products mode', { productIds: productIds.length });
		for (const id of productIds) {
			catalog.push({
				ean: null,
				name: null,
				price: null,
				vatRate: 5,
				externalId: id,
				brand: null,
				categoryPath: [],
				category: null,
			});
		}
		await enrichAndPush(catalog);
	} else {
		let pageToken = null;
		let pages = 0;

		log.info('Phase 1: listing only (no BOP)', { maxProducts, category, pageDelayMs, enrichEan });

		const pushListing = async (items) => {
			if (!enrichEan) {
				await Actor.pushData(items);
			}
		};

		while (catalog.length < maxProducts && pages < 400) {
			const result = await fetchListingWithRetry(pageToken);
			if (!result.ok) {
				log.error(`Giving up on listing after WAF retries (HTTP ${result.status}). Have ${catalog.length} so far.`);
				break;
			}
			if (!result.items.length) {
				log.warning('Empty page — stop listing');
				break;
			}

			const batch = [];
			for (const item of result.items) {
				catalog.push(item);
				batch.push(item);
				if (catalog.length >= maxProducts) break;
			}
			await pushListing(batch);

			pages += 1;
			log.info(`Listing page ${pages}: ${catalog.length}/${maxProducts}`);
			pageToken = result.nextPageToken;
			if (!pageToken) {
				log.info('No nextPageToken — listing done');
				break;
			}
			if (pageDelayMs > 0) await sleep(pageDelayMs);
		}

		log.info(`Phase 1 done: ${catalog.length} products`);

		if (enrichEan && catalog.length) {
			await enrichAndPush(catalog);
		} else if (!enrichEan) {
			log.info('enrichEan=false — listing already pushed (ean null)');
		}
	}

	log.info(`Done. Collected ${catalog.length} products.`);
} finally {
	await browser.close();
}

await Actor.exit();

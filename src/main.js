/**
 * Auchan PL catalog → Apify dataset.
 * WAF blokuje goły fetch z datacenter — używamy Playwright i wołamy API w kontekście przeglądarki.
 */
import { Actor, log } from 'apify';
import { chromium } from 'playwright';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const maxProducts = Number(input.maxProducts ?? 1000);
/** Domyślnie: Artykuły spożywcze. */
const category = String(input.category ?? 'e51e31a6-433c-49ce-8080-0d9e9c15e4d9');

const browser = await chromium.launch({
	headless: true,
	args: ['--disable-blink-features=AutomationControlled'],
});
const page = await browser.newPage({
	locale: 'pl-PL',
	userAgent:
		'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
});

try {
	log.info('Open Auchan homepage (WAF / cookies)');
	await page.goto('https://zakupy.auchan.pl/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
	try {
		const accept = page.getByRole('button', { name: /Akceptuję wszystkie/i });
		if (await accept.isVisible({ timeout: 5000 })) {
			await accept.click({ timeout: 5000 });
		}
	} catch {
		/* banner optional */
	}

	let collected = 0;
	let pageToken = null;
	let pages = 0;

	log.info('Start Auchan catalog fetch', { maxProducts, category });

	while (collected < maxProducts && pages < 200) {
		const result = await page.evaluate(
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
				if (!res.ok) {
					return { ok: false, status: res.status, body: text.slice(0, 300) };
				}
				const data = JSON.parse(text);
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
						// Poziom 2 (np. „Mleko, nabiał i jaja”) — sensowna grupa w sklepie;
						// fallback: top-level albo null.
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

		if (!result.ok) {
			throw new Error(`Auchan API HTTP ${result.status}: ${result.body}`);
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
		const withEan = await page.evaluate(async (rows) => {
			const out = [];
			for (const item of rows) {
				let ean = null;
				if (item.externalId) {
					try {
						const res = await fetch(
							`/api/webproductpagews/v5/products/bop?retailerProductId=${encodeURIComponent(item.externalId)}`,
							{ headers: { Accept: 'application/json' } },
						);
						if (res.ok) {
							const data = await res.json();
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
							// kategoria z PDP na wypadek braku w listingu
							if ((!item.category || !item.categoryPath?.length) && Array.isArray(data?.product?.categoryPath)) {
								const categoryPath = data.product.categoryPath.filter(Boolean).map(String);
								item.categoryPath = categoryPath;
								item.category = categoryPath[1] || categoryPath[0] || item.category || null;
							}
						}
					} catch {
						/* zostaw ean null */
					}
				}
				out.push({ ...item, ean });
			}
			return out;
		}, batch);

		for (const item of withEan) {
			await Actor.pushData(item);
		}
		log.info(`EAN filled ${withEan.filter((i) => i.ean).length}/${withEan.length}`);

		pages += 1;
		log.info(`Collected ${collected}/${maxProducts} (page ${pages})`);
		pageToken = result.nextPageToken;
		if (!pageToken) {
			log.info('No nextPageToken — done');
			break;
		}
	}

	log.info(`Done. Pushed ${collected} products.`);
} finally {
	await browser.close();
}

await Actor.exit();

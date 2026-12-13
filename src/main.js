/**
 * Auchan PL catalog → Apify dataset.
 * Batch job (not Standby): kończy się po zebraniu produktów.
 */
import { Actor, log } from 'apify';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const maxProducts = Number(input.maxProducts ?? 1000);
const listId = String(input.listId ?? '8029');
const cacheSegmentationCode = String(input.cacheSegmentationCode ?? '019_DEF');

const headers = {
	Accept: 'application/json, text/plain, */*',
	'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
	'User-Agent':
		'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
	Referer: `https://zakupy.auchan.pl/shop/list/${listId}?shType=id`,
	Origin: 'https://zakupy.auchan.pl',
};

let collected = 0;
let page = 1;
let emptyStreak = 0;

log.info('Start Auchan catalog fetch', { maxProducts, listId, cacheSegmentationCode });

while (collected < maxProducts && page <= 100) {
	const url = new URL('https://zakupy.auchan.pl/api/v2/cache/products');
	url.searchParams.set('listId', listId);
	url.searchParams.set('itemsPerPage', '40');
	url.searchParams.set('page', String(page));
	url.searchParams.set('cacheSegmentationCode', cacheSegmentationCode);
	url.searchParams.set('hl', 'pl');

	log.info(`GET page ${page}`, { url: url.toString() });

	const res = await fetch(url, { headers });
	if (!res.ok) {
		const body = await res.text();
		throw new Error(`Auchan API HTTP ${res.status}: ${body.slice(0, 300)}`);
	}

	const data = await res.json();
	const items = data?.results ?? data?.products ?? data?.items ?? data?.data ?? [];
	if (!Array.isArray(items) || items.length === 0) {
		emptyStreak += 1;
		log.warning(`Empty page ${page}`);
		if (emptyStreak >= 2) break;
		page += 1;
		continue;
	}
	emptyStreak = 0;

	for (const p of items) {
		const variant = p.defaultVariant ?? p.variant ?? p;
		const ean = variant.ean ?? variant.barcode ?? variant.gtin ?? p.ean ?? null;
		const name = variant.name ?? p.name ?? p.title ?? null;
		const priceRaw =
			variant.price ?? variant.promo_price ?? variant.sellingPrice ?? p.price ?? p.promo_price ?? null;
		if (!name) continue;

		await Actor.pushData({
			ean: ean ? String(ean) : null,
			name: String(name),
			price: priceRaw == null ? null : Number(priceRaw),
			vatRate: Number(p.vatRate ?? p.vat ?? variant.vatRate ?? 23),
			externalId: String(p.id ?? variant.id ?? p.productId ?? ''),
			category: p.categoryName ?? p.category ?? null,
		});
		collected += 1;
		if (collected >= maxProducts) break;
	}

	log.info(`Collected ${collected}/${maxProducts}`);
	if (data.pageCount && page >= Number(data.pageCount)) break;
	page += 1;
}

log.info(`Done. Pushed ${collected} products.`);
await Actor.exit();

/**
 * Napełnia aktywny koszyk Auchan (bez płatności).
 * API (SPA): POST /api/cart/v1/carts/active/apply-quantity
 * Body: [{ productId: <UUID>, quantity: <number> }]
 * retailerProductId (np. 00997334) → productId UUID przez BOP.
 * Odbiór osobisty: CUSTOMER_COLLECTION (propozycja 61ffc645-…).
 */
import { chromium } from 'playwright';
import { createLog, loadApify } from './log.js';

const COLLECTION_PROPOSITION_ID = '61ffc645-524b-4aa4-b998-7ef46ce9a930';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isTransientNavError(err) {
	const msg = String(err?.message ?? err ?? '');
	return /ERR_NETWORK_CHANGED|ERR_CONNECTION_|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|Timeout|net::ERR_/i.test(msg);
}

export async function runCartFill(input) {
	const log = await createLog();
	const items = Array.isArray(input.items)
		? input.items
				.map((row) => ({
					retailerProductId: String(row.retailerProductId ?? row.externalId ?? '').trim(),
					quantity: Math.max(1, Number(row.quantity ?? 1)),
					name: row.name ? String(row.name) : null,
				}))
				.filter((row) => row.retailerProductId)
		: [];
	const dryRun = Boolean(input.dryRun);
	const email = String(input.auchanEmail ?? process.env.AUCHAN_EMAIL ?? '').trim();
	const password = String(input.auchanPassword ?? process.env.AUCHAN_PASSWORD ?? '');
	const delayMs = Math.max(0, Number(input.requestDelayMs ?? 800));
	const pickupStoreQuery = String(input.pickupStoreQuery ?? input.pickupStoreId ?? '').trim();
	// Domyślnie SKIP — preferCollection psuje fill redirectem OAuth; odbiór ustaw ręcznie na koncie.
	const doPreferCollection = input.preferCollection === true;
	const headless =
		input.headless !== false &&
		String(process.env.HEADLESS ?? 'true').toLowerCase() !== 'false';
	const localMode = input.localMode === true || process.env.CART_FILL_LOCAL === '1';

	const apifyMod = localMode ? null : await loadApify();
	const Actor = apifyMod?.Actor ?? null;
	if (!localMode && !Actor) {
		throw new Error('Pakiet apify jest wymagany poza localMode (Actor.pushData)');
	}

	async function pushData(record) {
		if (localMode || !Actor) return;
		try {
			await Actor.pushData(record);
		} catch {
			/* Apify dataset niedostępny poza Actorem */
		}
	}

	if (!items.length) {
		throw new Error('cartFill wymaga items: [{ retailerProductId, quantity }]');
	}
	if (!email || !password) {
		throw new Error('cartFill wymaga auchanEmail + auchanPassword (lub AUCHAN_EMAIL / AUCHAN_PASSWORD)');
	}

	const browser = await chromium.launch({
		headless,
		args: ['--disable-blink-features=AutomationControlled'],
	});

	const newPage = async () =>
		browser.newPage({
			locale: 'pl-PL',
			userAgent:
				'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
		});

	let page = await newPage();

	async function warmSession({ maxAttempts = 5 } = {}) {
		let lastErr = null;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			try {
				log.info(`Open Auchan homepage${attempt > 1 ? ` attempt ${attempt}/${maxAttempts}` : ''}`);
				await page.goto('https://zakupy.auchan.pl/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
				try {
					const accept = page.getByRole('button', { name: /Akceptuję wszystkie/i });
					if (await accept.isVisible({ timeout: 5000 })) {
						await accept.click({ timeout: 5000 });
					}
				} catch {
					/* optional */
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

	async function clickIfVisible(locator, timeout = 3000) {
		try {
			if (await locator.isVisible({ timeout })) {
				await locator.click({ timeout: 10_000 });
				return true;
			}
		} catch {
			/* ignore */
		}
		return false;
	}

	async function hasLoginForm() {
		return page
			.locator('input[type="password"], input[name="password"], #password')
			.first()
			.isVisible({ timeout: 800 })
			.catch(() => false);
	}

	/**
	 * Login IdP siedzi na konto.auchan.pl/authorization?...RemoteAccess... —
	 * NIE mylić z prawdziwym consent (RemoteAccessAuthorizationPage.apexp).
	 */
	async function completeOauthConsentIfPresent(attemptRef) {
		const url = page.url();
		if (!/konto\.auchan\.pl/i.test(url)) return false;
		if (await hasLoginForm()) return false; // to formularz logowania, nie Allow
		const isConsentPath = /RemoteAccessAuthorizationPage\.apexp/i.test(url) || /\/setup\/secur\//i.test(url);
		const allowBtn = page
			.getByRole('button', { name: /^(Allow|Zezwól|Zezwól na dostęp|Allow Access)$/i })
			.or(page.locator('#oaapprove, input#oaapprove, input[name="save"][value*="Allow" i]'))
			.first();
		const allowVisible = await allowBtn.isVisible({ timeout: 1500 }).catch(() => false);
		if (!isConsentPath && !allowVisible) return false;
		if (attemptRef.count >= 3) {
			log.warning('OAuth Allow: limit 3 prób — czekam na redirect');
			return false;
		}
		attemptRef.count += 1;
		log.info(`OAuth consent — Allow attempt ${attemptRef.count}/3`);
		if (allowVisible) {
			await allowBtn.click({ timeout: 10_000 }).catch(() => {});
			await sleep(2500);
			return true;
		}
		return false;
	}

	async function waitUntilLoggedIn({ timeoutMs = 120_000 } = {}) {
		const deadline = Date.now() + timeoutMs;
		const allowAttempts = { count: 0 };
		let last = { isLoggedIn: false, token: null, url: page.url() };
		let lastLogAt = 0;
		let shopReloadDone = false;
		while (Date.now() < deadline) {
			await completeOauthConsentIfPresent(allowAttempts);
			const url = page.url();
			last = { ...(await readCsrfContext().catch(() => ({ isLoggedIn: false, token: null }))), url };

			if (Date.now() - lastLogAt > 15_000) {
				lastLogAt = Date.now();
				log.info('Waiting for shop session', {
					url: url.slice(0, 120),
					isLoggedIn: last.isLoggedIn,
					hasLoginForm: await hasLoginForm(),
				});
			}

			if (/zakupy\.auchan\.pl/i.test(url) && last.isLoggedIn && last.token) {
				return last;
			}

			if (/zakupy\.auchan\.pl/i.test(url) && !last.isLoggedIn && !shopReloadDone) {
				// Jednorazowy reload SSR po powrocie z IdP (nie co 2 s).
				shopReloadDone = true;
				log.info('One-shot reload after IdP return');
				await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
				await sleep(2000);
				last = { ...(await readCsrfContext().catch(() => ({ isLoggedIn: false, token: null }))), url: page.url() };
				if (last.isLoggedIn && last.token) return last;
			}

			// Formularz logowania nadal widoczny = submit nie przeszedł / złe hasło
			if (/konto\.auchan\.pl/i.test(url) && (await hasLoginForm())) {
				const errText = await page
					.locator('.error, .loginError, [role="alert"], .slds-notify')
					.first()
					.textContent({ timeout: 500 })
					.catch(() => null);
				if (errText && errText.trim()) {
					throw new Error(`Logowanie odrzucone przez IdP: ${errText.trim().slice(0, 200)}`);
				}
			}

			await sleep(2000);
		}
		throw new Error(
			`Login nie ustawił session.isLoggedIn (url=${last.url?.slice(0, 160)}, csrf=${Boolean(last.token)}). ` +
				`GET /cart działa też anonimowo — nie jest dowodem logowania.`,
		);
	}

	async function login() {
		log.info('Login to Auchan account');
		// Wejście przez /login sklepu — zachowuje OAuth return URL (nie skacz ręcznie na IdP).
		await page.goto('https://zakupy.auchan.pl/login', { waitUntil: 'domcontentloaded', timeout: 60_000 });
		await sleep(2000);

		const emailField = page
			.locator('input[type="email"], input[name="username"], input[name="email"], #username, #email')
			.first();
		const passwordField = page.locator('input[type="password"], input[name="password"], #password').first();
		await emailField.waitFor({ state: 'visible', timeout: 45_000 });
		await emailField.click({ timeout: 5000 });
		await emailField.fill('');
		await emailField.fill(email);
		await passwordField.click({ timeout: 5000 });
		await passwordField.fill('');
		await passwordField.fill(password);

		// Tylko przycisk „Logowanie” — bez fallbacku na dowolny submit (pętla OAuth).
		const submit = page.getByRole('button', { name: /^Logowanie$/i }).first();
		await submit.click({ timeout: 15_000 });

		// Poczekaj aż formularz zniknie albo wrócimy do sklepu (bez spamowania Allow).
		await Promise.race([
			page.waitForURL(/zakupy\.auchan\.pl/i, { timeout: 90_000 }),
			passwordField.waitFor({ state: 'hidden', timeout: 90_000 }),
			page.waitForURL(/RemoteAccessAuthorizationPage\.apexp/i, { timeout: 90_000 }),
		]).catch(() => {});
		await sleep(1500);

		if (await hasLoginForm()) {
			const errText = await page
				.locator('.error, .loginError, [role="alert"], .slds-notify')
				.first()
				.textContent({ timeout: 1000 })
				.catch(() => null);
			throw new Error(
				`Po kliknięciu Logowanie nadal widać formularz (url=${page.url().slice(0, 120)}` +
					`${errText ? `, err=${errText.trim().slice(0, 160)}` : ''})`,
			);
		}

		const csrf = await waitUntilLoggedIn({ timeoutMs: 90_000 });
		log.info('Logged in — session OK', { csrf: Boolean(csrf.token), isLoggedIn: csrf.isLoggedIn, url: page.url() });
	}

	async function safeGoto(url, { timeout = 60_000, attempts = 3 } = {}) {
		let lastErr = null;
		for (let i = 1; i <= attempts; i++) {
			try {
				await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
				// Po logowaniu IdP czasem jeszcze redirectuje — poczekaj na spokój.
				await page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {});
				await sleep(800);
				if (/konto\.auchan\.pl|authorization|RemoteAccess/i.test(page.url())) {
					lastErr = new Error(`Nadal na IdP po goto (${page.url().slice(0, 120)})`);
					await sleep(2500);
					continue;
				}
				return;
			} catch (err) {
				lastErr = err instanceof Error ? err : new Error(String(err));
				const msg = String(err?.message ?? err);
				if (/interrupted by another navigation/i.test(msg) && i < attempts) {
					log.warning(`Navigation interrupted — wait & retry (${i}/${attempts})`);
					await sleep(2500);
					continue;
				}
				if (i < attempts && isTransientNavError(err)) {
					await sleep(1500 * i);
					continue;
				}
				throw lastErr;
			}
		}
		throw lastErr ?? new Error(`safeGoto failed for ${url}`);
	}

	async function ensureShopOrigin() {
		if (/zakupy\.auchan\.pl/i.test(page.url()) && !/authorization|RemoteAccess/i.test(page.url())) {
			return;
		}
		await safeGoto('https://zakupy.auchan.pl/');
	}

	async function preferCollection() {
		log.info('Prefer click & collect (CUSTOMER_COLLECTION)', {
			propositionId: COLLECTION_PROPOSITION_ID,
			pickupStoreQuery: pickupStoreQuery || null,
		});
		// Całość opcjonalna — błąd tu NIE może zabić fillu.
		try {
			await safeGoto('https://zakupy.auchan.pl/checkout/delivery', { timeout: 45_000 });
			const collection = page.getByRole('button', { name: /Odbiór|Click.?collect|Odbierz/i }).first();
			if (await collection.isVisible({ timeout: 8000 })) {
				await collection.click({ timeout: 8000 });
				await sleep(1000);
			}
			if (pickupStoreQuery) {
				const search = page.getByPlaceholder(/Szukaj|miasto|kod|sklep/i).first();
				if (await search.isVisible({ timeout: 5000 })) {
					await search.fill(pickupStoreQuery);
					await sleep(1500);
					const option = page.getByText(new RegExp(pickupStoreQuery, 'i')).first();
					if (await option.isVisible({ timeout: 5000 })) {
						await option.click({ timeout: 5000 });
					}
				}
			}
		} catch (err) {
			log.warning(`Nie ustawiono punktu odbioru automatycznie (${err?.message ?? err}). Kontynuuję fill.`);
		}
		try {
			await ensureShopOrigin();
		} catch (navErr) {
			log.warning(`Powrót na sklep po preferCollection: ${navErr?.message ?? navErr}`);
		}
	}

	async function resolveProduct(retailerProductId) {
		return page.evaluate(async (id) => {
			const res = await fetch(
				`/api/webproductpagews/v5/products/bop?retailerProductId=${encodeURIComponent(id)}`,
				{ headers: { Accept: 'application/json' }, credentials: 'include' },
			);
			const text = await res.text();
			if (!res.ok || !text.trim() || /^\s*</.test(text) || /Human Verification/i.test(text)) {
				return { ok: false, status: res.status, body: text.slice(0, 200) };
			}
			let data;
			try {
				data = JSON.parse(text);
			} catch {
				return { ok: false, status: res.status, body: 'invalid json' };
			}
			const p = data.product ?? {};
			return {
				ok: true,
				productId: p.productId ? String(p.productId) : null,
				retailerProductId: String(p.retailerProductId ?? id),
				name: p.name ? String(p.name) : null,
				available: p.available !== false,
			};
		}, retailerProductId);
	}

	async function readCsrfContext() {
		return page.evaluate(() => {
			const state = window.__INITIAL_STATE__;
			const token = state?.session?.csrf?.token ? String(state.session.csrf.token) : null;
			const version =
				state?.session?.metadata?.assetVersion ||
				state?.retailerSettings?.['theme-asset-version'] ||
				'web';
			const pageViewId = state?.session?.metadata?.pageViewId || state?.metadata?.pageViewId || null;
			const clientRouteId =
				state?.session?.metadata?.clientRouteId ||
				state?.metadata?.clientRouteId ||
				(typeof location !== 'undefined' ? location.pathname : null);
			return {
				token,
				version: String(version),
				isLoggedIn: Boolean(state?.session?.isLoggedIn),
				pageViewId: pageViewId ? String(pageViewId) : null,
				clientRouteId: clientRouteId ? String(clientRouteId) : null,
			};
		});
	}

	async function dismissCookieBanner() {
		const btn = page.getByRole('button', {
			name: /Akceptuję wszystkie|Accept all|Zgadzam się|Allow all/i,
		});
		if (await btn.isVisible({ timeout: 3000 }).catch(() => false)) {
			await btn.click({ timeout: 5000 }).catch(() => {});
			await sleep(800);
		}
		// OneTrust overlay czasem zostaje
		await page
			.locator('#onetrust-accept-btn-handler, button.onetrust-close-btn-handler')
			.first()
			.click({ timeout: 2000 })
			.catch(() => {});
		await page
			.evaluate(() => {
				const el = document.querySelector('#onetrust-consent-sdk');
				if (el) el.remove();
			})
			.catch(() => {});
	}

	async function postApplyQuantity(payload, ctx) {
		// page.request używa jar cookies przeglądarki (pewniejsze niż fetch w evaluate).
		const headers = {
			Accept: 'application/json',
			'Content-Type': 'application/json; charset=utf-8',
			'X-CSRF-TOKEN': ctx.token,
			'ecom-request-source': 'web',
			'ecom-request-source-version': ctx.version,
			Origin: 'https://zakupy.auchan.pl',
			Referer: page.url(),
		};
		if (ctx.pageViewId) headers['page-view-id'] = ctx.pageViewId;
		if (ctx.clientRouteId) headers['client-route-id'] = ctx.clientRouteId;
		const res = await page.request.post(
			'https://zakupy.auchan.pl/api/cart/v1/carts/active/apply-quantity',
			{ data: payload, headers },
		);
		const text = await res.text();
		let data = null;
		try {
			data = text ? JSON.parse(text) : null;
		} catch {
			data = { raw: text.slice(0, 500) };
		}
		return {
			status: res.status(),
			ok: res.ok(),
			data,
			csrfFailure: res.headers()['ecom-csrf-failure'] ?? null,
			sessionType: res.headers()['ecom-session-type'] ?? null,
		};
	}

	async function addViaProductUi(row) {
		// Fallback gdy API wraca 403 CSRF/WAF — klik „Dodaj” jak człowiek.
		const query = encodeURIComponent(row.retailerProductId || row.name || '');
		log.info('UI add-to-cart fallback', { retailerProductId: row.retailerProductId });
		await page.goto(`https://zakupy.auchan.pl/search?text=${query}`, {
			waitUntil: 'domcontentloaded',
			timeout: 60_000,
		});
		await dismissCookieBanner();
		await sleep(1500);
		// Unikaj top-nav „produkty-z-tv” — szukaj karty wyniku.
		const productLink = page
			.locator(
				'main a[href*="/product/"], main a[href*="/p/"], [data-testid*="product"] a, a[href*="/shop/product"]',
			)
			.first();
		if (await productLink.isVisible({ timeout: 8000 }).catch(() => false)) {
			await productLink.click({ timeout: 10_000 });
			await sleep(2000);
			await dismissCookieBanner();
		} else {
			return { status: 0, ok: false, data: { error: 'Brak wyniku produktu w search' } };
		}
		const addBtn = page
			.getByRole('button', { name: /Dodaj do koszyka|Do koszyka|Dodaj/i })
			.first();
		if (!(await addBtn.isVisible({ timeout: 10_000 }).catch(() => false))) {
			return { status: 0, ok: false, data: { error: 'Brak przycisku Dodaj na stronie produktu' } };
		}
		await addBtn.click({ timeout: 10_000 });
		await sleep(2500);
		const cart = await readCart();
		const found = (cart.items || []).some(
			(it) => String(it.productId) === String(row.productId) || (it.quantity ?? 0) > 0,
		);
		return {
			status: found || (cart.itemCount ?? 0) > 0 ? 200 : 0,
			ok: found || (cart.itemCount ?? 0) > 0,
			data: { via: 'ui', cart },
		};
	}

	async function applyQuantities(lines, rowMeta = null) {
		// Auchan SPA: POST wymaga X-CSRF-TOKEN + ecom-request-source (inaczej 403 ecom-csrf-failure).
		let ctx = await readCsrfContext();
		if (!ctx.isLoggedIn || !ctx.token) {
			await ensureShopOrigin();
			await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
			await sleep(1000);
			ctx = await readCsrfContext();
		}
		if (!ctx.isLoggedIn) {
			return {
				status: 0,
				ok: false,
				data: { error: 'Brak zalogowanej sesji (session.isLoggedIn=false) — apply-quantity będzie 403' },
			};
		}
		if (!ctx.token) {
			return { status: 0, ok: false, data: { error: 'Brak CSRF token w __INITIAL_STATE__' } };
		}

		const bodies = [
			lines.map((line) => ({
				productId: line.productId,
				quantity: { quantityInBasket: Number(line.quantity) || 1 },
			})),
			lines.map((line) => ({
				productId: line.productId,
				quantity: Number(line.quantity) || 1,
			})),
		];

		let last = null;
		for (const payload of bodies) {
			last = await postApplyQuantity(payload, ctx);
			log.info('apply-quantity attempt', {
				status: last.status,
				csrfFailure: last.csrfFailure,
				qtyShape: typeof payload[0]?.quantity,
			});
			if (last.ok) return last;
			if (last.csrfFailure === 'true') {
				log.warning('CSRF failure — reload + fresh token');
				await page.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 });
				await sleep(1500);
				ctx = await readCsrfContext();
				if (ctx.token) {
					last = await postApplyQuantity(payload, ctx);
					if (last.ok) return last;
				}
			}
		}

		if (rowMeta) {
			const ui = await addViaProductUi({ ...rowMeta, productId: lines[0]?.productId });
			if (ui.ok) return ui;
			last = { ...last, uiFallback: ui };
		}
		return last;
	}

	async function readCart() {
		return page.evaluate(async () => {
			const res = await fetch('/api/cart/v1/carts/active', {
				credentials: 'include',
				headers: { Accept: 'application/json' },
			});
			const text = await res.text();
			let data = null;
			try {
				data = JSON.parse(text);
			} catch {
				return { status: res.status, ok: false, raw: text.slice(0, 400) };
			}
			const items = [];
			const groups = data.items ?? data.itemGroups ?? [];
			if (Array.isArray(data.items)) {
				for (const it of data.items) {
					items.push({
						productId: it.productId,
						quantity: it.quantity?.quantityInBasket ?? it.quantity ?? null,
						name: it.name ?? it.productName ?? null,
					});
				}
			} else if (Array.isArray(groups)) {
				for (const g of groups) {
					for (const it of g.items ?? []) {
						items.push({
							productId: it.productId,
							quantity: it.quantity?.quantityInBasket ?? it.quantity ?? null,
							name: it.name ?? it.productName ?? null,
						});
					}
				}
			}
			return {
				status: res.status,
				ok: res.ok,
				itemCount: items.length,
				items,
				restrictions: data.activeCheckoutGroup?.checkoutRestrictions ?? null,
				shippingGroupTypeDisplayName: data.activeCheckoutGroup?.shippingGroupTypeDisplayName ?? null,
				totals: data.activeCheckoutGroupTotals?.display ?? null,
			};
		});
	}

	if (!localMode) {
		Actor.on('aborting', async () => {
			log.warning('Aborting cartFill');
			try {
				await browser.close();
			} catch {
				/* ignore */
			}
			await Actor.exit();
		});
	}

	try {
		log.info('cartFill start', {
			itemCount: items.length,
			dryRun,
			preferCollection: doPreferCollection,
			localMode,
			headless,
		});
		await warmSession();
		await dismissCookieBanner();
		await login();
		await ensureShopOrigin();
		await dismissCookieBanner();
		if (doPreferCollection) {
			await preferCollection();
		} else {
			log.info('Skipping preferCollection (set preferCollection:true to enable)');
		}

		const added = [];
		const failed = [];

		for (const row of items) {
			const resolved = await resolveProduct(row.retailerProductId);
			if (!resolved.ok || !resolved.productId) {
				failed.push({
					...row,
					reason: `resolve failed HTTP ${resolved.status}: ${resolved.body ?? ''}`,
				});
				await pushData({
					recordType: 'item_result',
					status: 'FAILED',
					retailerProductId: row.retailerProductId,
					quantity: row.quantity,
					error: resolved.body ?? `HTTP ${resolved.status}`,
				});
				continue;
			}
			if (resolved.available === false) {
				failed.push({ ...row, productId: resolved.productId, reason: 'unavailable' });
				await pushData({
					recordType: 'item_result',
					status: 'FAILED',
					retailerProductId: row.retailerProductId,
					productId: resolved.productId,
					name: resolved.name,
					quantity: row.quantity,
					error: 'unavailable',
				});
				continue;
			}

			if (dryRun) {
				added.push({
					retailerProductId: row.retailerProductId,
					productId: resolved.productId,
					name: resolved.name ?? row.name,
					quantity: row.quantity,
					dryRun: true,
				});
				await pushData({
					recordType: 'item_result',
					status: 'DRY_RUN',
					retailerProductId: row.retailerProductId,
					productId: resolved.productId,
					name: resolved.name ?? row.name,
					quantity: row.quantity,
				});
			} else {
				const result = await applyQuantities(
					[{ productId: resolved.productId, quantity: row.quantity }],
					{
						retailerProductId: row.retailerProductId,
						name: resolved.name ?? row.name,
						productId: resolved.productId,
					},
				);
				if (!result.ok) {
					const errDetail = result.csrfFailure
						? `HTTP ${result.status} csrfFailure=${result.csrfFailure}`
						: `HTTP ${result.status}`;
					failed.push({
						...row,
						productId: resolved.productId,
						reason: `apply-quantity ${errDetail}`,
						response: result.data,
					});
					await pushData({
						recordType: 'item_result',
						status: 'FAILED',
						retailerProductId: row.retailerProductId,
						productId: resolved.productId,
						name: resolved.name ?? row.name,
						quantity: row.quantity,
						error: errDetail,
						csrfFailure: result.csrfFailure ?? null,
						response: result.data,
					});
				} else {
					added.push({
						retailerProductId: row.retailerProductId,
						productId: resolved.productId,
						name: resolved.name ?? row.name,
						quantity: row.quantity,
					});
					await pushData({
						recordType: 'item_result',
						status: 'ADDED',
						retailerProductId: row.retailerProductId,
						productId: resolved.productId,
						name: resolved.name ?? row.name,
						quantity: row.quantity,
					});
				}
			}
			if (delayMs > 0) await sleep(delayMs);
		}

		const cart = dryRun ? null : await readCart();
		const summary = {
			ok: failed.length === 0 && added.length > 0,
			recordType: 'cart_summary',
			dryRun,
			addedCount: added.length,
			failedCount: failed.length,
			added,
			failed,
			cart,
			note: 'STOP przed płatnością — operator sprawdza koszyk w Auchan i płaci ręcznie (odbiór osobisty).',
		};
		await pushData(summary);
		if (!localMode) {
			try {
				await Actor.setValue('CART_FILL_RESULT', summary);
			} catch {
				/* ignore */
			}
		}
		log.info('cartFill done', {
			added: added.length,
			failed: failed.length,
			cartItems: cart?.itemCount ?? null,
		});
		return summary;
	} finally {
		await browser.close();
	}
}

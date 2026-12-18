/**
 * Lokalny HTTP worker: Playwright cartFill bez Apify.
 * ceryx: app.auchan.cart-worker-url=http://127.0.0.1:8091
 *
 *   npm run worker
 *   HEADLESS=false npm run worker   # widoczna przeglądarka
 */
process.env.CART_FILL_LOCAL = '1';

import http from 'node:http';
import { log } from 'apify';
import { runCartFill } from './cartFill.js';

const PORT = Number(process.env.PORT ?? process.env.CART_WORKER_PORT ?? 8091);
const HOST = process.env.HOST ?? '127.0.0.1';

let busy = false;

function sendJson(res, status, body) {
	const payload = JSON.stringify(body);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(payload),
	});
	res.end(payload);
}

async function readJson(req) {
	const chunks = [];
	for await (const chunk of req) {
		chunks.push(chunk);
	}
	const raw = Buffer.concat(chunks).toString('utf8');
	if (!raw.trim()) return {};
	return JSON.parse(raw);
}

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);

	if (req.method === 'GET' && url.pathname === '/health') {
		sendJson(res, 200, { ok: true, busy });
		return;
	}

	if (req.method === 'POST' && url.pathname === '/fill') {
		if (busy) {
			sendJson(res, 409, { ok: false, error: 'Worker zajęty — jeden fill naraz' });
			return;
		}
		busy = true;
		const started = Date.now();
		try {
			const body = await readJson(req);
			log.info('localWorker /fill', {
				itemCount: Array.isArray(body.items) ? body.items.length : 0,
				dryRun: Boolean(body.dryRun),
			});
			const result = await runCartFill({
				...body,
				localMode: true,
				headless: body.headless !== false && process.env.HEADLESS !== 'false',
			});
			sendJson(res, 200, {
				ok: Boolean(result?.ok),
				ms: Date.now() - started,
				...result,
			});
		} catch (err) {
			log.error('localWorker /fill failed', { error: String(err?.message ?? err) });
			sendJson(res, 500, {
				ok: false,
				error: String(err?.message ?? err),
				ms: Date.now() - started,
			});
		} finally {
			busy = false;
		}
		return;
	}

	sendJson(res, 404, {
		ok: false,
		error: 'Not found',
		endpoints: ['GET /health', 'POST /fill'],
	});
});

server.listen(PORT, HOST, () => {
	log.info(`Auchan cart worker listening on http://${HOST}:${PORT}`);
	log.info('POST /fill  GET /health');
});

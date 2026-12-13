# Auchan PL catalog (Apify Actor)

Batch Actor: pobiera produkty z `zakupy.auchan.pl` do datasetu.

## Apify

1. Build z tego repo (`https://github.com/ciernie-i-oset/actor-apify.git`)
2. Start z inputem np. `{ "maxProducts": 100, "listId": "8029" }`
3. Skopiuj **dataset ID**
4. Import do ceryx:

```http
POST /catalog/import/apify
Authorization: Bearer <operator-jwt>
{ "datasetId": "<id>" }
```

Wymaga `APIFY_TOKEN` w ceryx.

## Lokalnie

```bash
npm install
npx apify run -p
```

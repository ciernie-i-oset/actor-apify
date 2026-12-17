# Auchan PL catalog + cart fill (Apify Actor)

Dwa tryby (`mode`):

| mode | Co robi |
| --- | --- |
| `catalog` (domyślny) | Scraping katalogu → dataset (EAN z BOP) |
| `cartFill` | Loguje się na konto Auchan i napełnia koszyk (`apply-quantity`), **bez płatności** |

## Catalog

```json
{ "mode": "catalog", "maxProducts": 100 }
```

Import do ceryx:

```http
POST /catalog/import/apify
Authorization: Bearer <operator-jwt>
{ "datasetId": "<id>" }
```

## Cart fill (odbiór osobisty)

```json
{
  "mode": "cartFill",
  "auchanEmail": "...",
  "auchanPassword": "...",
  "pickupStoreQuery": "Gdańsk Szczęśliwa",
  "items": [
    { "retailerProductId": "00997334", "quantity": 2 },
    { "retailerProductId": "00638451", "quantity": 1 }
  ]
}
```

- API koszyka: `POST /api/cart/v1/carts/active/apply-quantity` z `productId` (UUID z BOP).
- Po runie sprawdź koszyk w Auchan, zapłać ręcznie, odbierz osobiście.
- `dryRun: true` — tylko resolve, bez dodawania do koszyka.

ceryx: `POST /purchasing/auchan/prepare` → `POST /purchasing/auchan/batches/{id}/fill`.

## Lokalnie

```bash
npm install
npx apify run -p
```

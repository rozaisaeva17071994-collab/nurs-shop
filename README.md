# NURS DANAT KG server

Node.js backend starter using Finik Web SDK (QR acquiring).

## Render settings
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Health check: `/health`

## Required Render Environment
Set every variable from `.env.example` in Render. Do not upload real keys to GitHub or send them in chat.
`PACKAGES_JSON` must contain your actual package IDs and prices. Example:
`{"diamonds_100":{"label":"100 diamonds","amount":100},"diamonds_310":{"label":"310 diamonds","amount":310}}`
The amounts above are examples only; replace them with the exact prices configured in your shop.

For `FINIK_ENV`, use `beta` while testing and `production` only after Finik activates your live credentials.
`FINIK_PRIVATE_PEM` is the private PEM contents. `FINIK_PUBLIC_KEY` is the Finik public key for the selected environment, used to verify webhooks.

## Routes
- `GET /` and `GET /health`
- `GET /api/config`
- `POST /api/orders` body: `{ "playerId": "...", "nickname": "...", "packageId": "..." }`
- `POST /api/payments/finik/create` body: `{ "orderId": "..." }`
- `POST /api/webhooks/finik` (Finik signature + timestamp verified)
- `GET /api/admin/orders` with `Authorization: Bearer ADMIN_TOKEN`
- `POST /api/admin/orders/:id/review` with `Authorization: Bearer ADMIN_TOKEN` and body `{ "decision": "approve" }` or `{ "decision": "reject" }`

## Important limitations before production
Orders are stored in memory for this starter and are lost on restart/redeploy. Connect a persistent database such as PostgreSQL before real sales.
This server only creates Finik QR payments; MVP Shop API and receipt-image upload are not implemented here.
The admin approval endpoint only approves an order after a verified Finik webhook has marked it `paid`.
Test with Finik beta first. Do not use real customer payments until database persistence, website integration, package prices, provider credentials and end-to-end tests are completed.

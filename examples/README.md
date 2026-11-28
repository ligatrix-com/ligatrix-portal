# Example requests

Two intake bodies for the Corvane demo, valid against
`schemas/intake-request.schema.json`. `npm run example` sends both to a
portal it starts in a temporary folder; you can send them yourself while
`npm start` runs, with the intake token it prints:

```sh
curl -s http://127.0.0.1:3000/api/requests \
  -H "Authorization: Bearer $PORTAL_INTAKE_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: crm:CS-88471" \
  --data @examples/requests/refund.json
```

- `refund.json`: a $318.40 refund, which a department manager can approve alone.
- `purchase.json`: a $7,850.00 purchase, at or above $5,000.00, so the
  manager's approval sends it on to the finance lead.

Corvane Supply Co. is fictional, and so is everything in these files.

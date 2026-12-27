Every tool answers with a `status`, the `tool` and an `operation_id`. This page is for people who build assistants. The assistant itself gets the same rules from pera when it connects.

## Statuses

| Status | What it means | What the assistant should do |
| --- | --- | --- |
| `succeeded` | Done. `tx_hashes` and `explorer` point to the chain, `result` holds the outcome. | Report it. |
| `pending_approval` | The owner decides. Comes with `approval_id`, `approve_url` and `expires_at`. | Tell the owner and wait with `approval_status`. Do not call the tool again. |
| `denied` | A rule turned it back. `rule` and `reason` say which. Nothing was signed. | Do not repeat it. Change the request, or tell the owner. |
| `submitted` | Bridge only. The money left Stellar and has not arrived yet. | Wait with `approval_status` and the `operation_id`. |
| `failed` | It did not complete. `error` says why. | If `tx_hashes` is empty and the cause is fixed, call again with a new `client_request_id`. |
| `unknown` | It was sent and no answer came back. It may have gone through. | Never repeat it. Look again later. |

`approval_status` has three more:

| Status | What it means |
| --- | --- |
| `waiting` | The owner has not decided yet. |
| `rejected` | The owner said no. Final. |
| `expired` | Nobody decided within 30 minutes. Final. |

## Waiting for the owner

Call `approval_status` with `wait_seconds: 50` until the status is no longer `waiting`. It answers as soon as something changes, so this is quicker and quieter than asking every few seconds.

```json
{ "approval_id": "26263e79…", "wait_seconds": 50 }
```

A request lapses after 30 minutes, so the loop always ends. Every waiting call takes one of the five places a token has at a time.

## What an answer looks like

A payment that needs the owner:

```json
{
  "status": "pending_approval",
  "tool": "pay",
  "operation_id": "147a1760…",
  "approval_id": "26263e79…",
  "approve_url": "https://<dashboard>/approvals/26263e79…",
  "expires_at": "2026-12-27T16:39:50.265Z",
  "rule": "no_grant",
  "reason": "No auto grant is active: the owner decides."
}
```

The same call when it is over the cap:

```json
{
  "status": "denied",
  "tool": "pay",
  "operation_id": "63461fe9…",
  "rule": "cap.per_call",
  "reason": "The call exceeds the owner's per-call cap."
}
```

Each answer comes twice, as `structuredContent` and as the same JSON in text, because some clients show the model only the text.

## Sending the same call again

If an answer got lost on the way, send the call again with the **same** `client_request_id`. pera returns the first outcome and runs nothing. Use a new id for every new thing you want to do.

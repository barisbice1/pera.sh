Every answer that is not a plain success names the rule behind it. The same codes appear in Activity, in the assistant's answer and in our tests.

pera checks them in this order: fixed rules, then lists, then caps, then the conditions of auto mode. The first one that applies is the one you see.

## Turned back

These end the request. No approval can overrule them.

```rules
deny
```

## Asks you

These only say why a request did not pass on its own. If auto mode is off, the code is always `no_grant`.

```rules
ask
```

## Passes

```rules
allow
```

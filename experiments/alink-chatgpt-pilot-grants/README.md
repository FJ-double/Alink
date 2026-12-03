# Pure synthetic Alink pilot grants

This standalone experiment targets N38 `48613f35aee288bd4252d7a00743b3850b41ee14`
and follows the separate preflight patch
`f77293a881eca071a22baee3082f977fa4e66426784d8ba8739764c30477db3f`.
It keeps that preflight and app unchanged. The mock pilot's `.invalid` resource,
fixture key and read scope are just strings. It opens no socket or browser,
contacts no service, and does not read a fixture file. Node 24's built-in SQLite
stores short-lived synthetic authorization state in temporary test files.

```sh
node --test experiments/alink-chatgpt-pilot-grants/grants.test.mjs
```

- Only one preselected synthetic device, client, exact callback, exact resource
  and scope are modeled. A pending request requires a canonical S256 challenge.
  It is not a grant. A distinct trusted in-process owner must approve exactly the
  mock file key, fixed device and read scope before the mock code is issued.
  A string resembling a stock Owner Token cannot act as this owner or grant.
- Exchange validates the same client, callback and resource, RFC 7636 verifier
  format, S256 match, deadline and unspent code. A SQLite write transaction
  consumes the code before releasing one opaque access token for the family.
  Code/token digests are stored, never raw values or verifiers; invalid and
  unavailable operations return constant denial without credential diagnostics.
  Family IDs identify consent, not authority. There is no receipt retry if
  delivery fails after the commit.
- Each authorization checks the exact device, client, resource, scope, fixture
  key, read operation, expiry and active family against current SQLite state.
  Owner revoke prevents the next authorization of the same token and invalidates
  outstanding codes; an expired/dead store denies rather than caching consent.
  Pending consent, code, and access have distinct deadlines, each clipped to a
  once-fixed, at-most-15-minute pilot window in the test database. Reopening
  the same DB cannot extend it. The harness assumes a trusted clock/DB; restoring
  or replacing either is outside the contract.

This is not an OAuth server or complete public-flow verification. HTTP transport,
SDK discovery, OAuth/RFC 9207 metadata, callback delivery, client/browser state
handling, refresh and refresh-family lifecycle, real owner or remote approval,
file-object containment, watchdog, actual credential storage, real routing and
ChatGPT/Gemini interoperability are out of scope. Nothing here activates a
tunnel or establishes permission to launch a pilot.

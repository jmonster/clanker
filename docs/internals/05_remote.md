# Remote environments

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

## Pixel Brite Link

[`PrivateConnection`](../../apps/server/src/privateConnection/PrivateConnection.ts) runs the
`pixelbrite-link` program beside the server. The phone app links the same library, and the
desktop app runs the same program once per link. Each link is a loopback port on the device whose
TCP connections reach the server's loopback port over Iroh.

- **Bytes pass through untouched**, so the `Host` header is the device's `127.0.0.1:<port>` at both
  ends. DPoP proofs, origins and WebSocket upgrades depend on that. Don't rewrite requests on the way.
- **A loopback address that is another machine.** Its route kind is `private`, not `loopback`. Ask
  `isPrivateAddress` before you treat a loopback address as this computer.
- **Two admissions.** The program lets in only devices that used an invitation or the pass. That
  grants no access to the server: the device still pairs, and its session has its own scopes and
  revocation. The server makes the pairing code when a device joins and hands it over the link, so
  none exists before. It stores the device once the program says it is in, because the program lets
  in every stored device without asking.
- **An invitation works once; the pass works until it is replaced.** The user's own devices read the
  pass from iCloud Keychain whenever they next wake, so it can't expire. Removing a device replaces
  the pass before the device is cut off, because its own request may be what removes it.
- **A removed device can read the new pass** while it is on the user's Apple Account, and it joins
  under another ID. So a removal also turns on `approval`: whoever comes by the pass waits for the
  user. An invitation needs no approval, because the user has just made it.
- **A device's sessions carry its ID** as their subject, `private-connection:<device ID>`, so that
  removing the device ends them too.
- **A copied state folder stays off.** The stored key is this server's identity on the relays, and
  two servers with one key take the device from each other.
- **The device's port never changes**, because it is the saved route's address.

## Peer links

- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's grant.
  Namespace retry keys by caller because callers share one target session.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- Keep thread relay read-only. Only Full access can mint client pairing on the target.
  Enforce it there. Keep pairing human-triggered and check every delegated scope for new links.

## Route traps

- Hosted pairing keeps the secret in the fragment and strips it from history.
- Chromium ignores PAC for loopback. Remote previews need fixed SOCKS5, renderer-issued media
  tickets per connection and no direct fallback. Tunnel loopback only, never link-local.
  Both listeners must verify the local OS user on Linux and macOS. Windows lacks that check.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops only servers it launched.
  Negotiate capabilities across versions. See [updates](07_server-updates.md).

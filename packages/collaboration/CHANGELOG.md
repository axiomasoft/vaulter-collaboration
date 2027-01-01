# Changelog

All notable changes to `axiomasoft/vaulter-collaboration` (private channel, release line `collaboration-v`) are documented here.
This file is independent of the root `CHANGELOG.md`, which belongs to the public channel only.

## Unreleased

- Stop rate-limiting signed hub calls: at the default `vaulter.routes.rate_limits.public` (60 per minute and IP) one hub ran
  out of requests within seconds of editing. Only calls that fail the signature check spend that rate now. Hosts that raised
  `VAULTER_RATE_LIMIT_PUBLIC_PER_MINUTE` for the hub can lower it again.

- Install the same version of the base Vaulter packages as the collaboration package.

- Use native Packman facets, closed-schema CollaborationOptions, coded errors and schema sets while preserving opt-in activation and secret diagnostics.

# TODO

## FlareSolverr for Cloudflare-protected indexers

Some public indexers (for example 1337x) sit behind a Cloudflare challenge
that Prowlarr cannot pass alone. Add FlareSolverr:

- [ ] Add a `flaresolverr` service to `compose.yaml`
      (`ghcr.io/flaresolverr/flaresolverr:latest`, port 8191, on the `helios`
      network, no published port needed).
- [ ] In `bootstrap/bootstrap.py`, create the Prowlarr indexer proxy
      (`POST /api/v1/indexerProxy`, implementation `FlareSolverr`,
      host `http://flaresolverr:8191/`, tag `flaresolverr`), idempotent.
- [ ] Document in `DEPLOY.md`: give the tag `flaresolverr` to each indexer
      that needs it.
- [ ] Add the container to `scripts/verify.sh` and the console status page.
- [ ] Prove it in the e2e test on the build node (`tests/e2e/`).

test:
    pnpm test

# Run the coverage gate used by pre-commit.
codecov:
    pnpm test:coverage

# Gate app/ (component) coverage from the vitest suite. server/ and shared/ are gated by codecov.
# Floors sit just below the 2026-12-25 baseline (88% lines, 78% branches); functions are not gated because inline Vue handlers count as functions.
codecov-components:
    pnpm test:coverage:components

check: test codecov codecov-components
    pnpm typecheck
    pnpm build

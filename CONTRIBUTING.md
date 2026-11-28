# Contributing

Thank you for helping improve ligatrix-portal.

## Run and test

You need Node.js 20 or later. There is nothing to install.

```sh
npm start
npm test
npm run lint
npm run example
```

`npm run reset` puts the demo data back as it was.

## Branches

- Branch from `main`, with a short descriptive name: `fix/form-amount-rounding`, `feat/request-search`.
- Keep one change per branch, and rebase on `main` before opening a pull request.

## Commit style

- Write the subject in the imperative, under 72 characters: « Add a status filter to the request list ».
- Use the body to say why the change is needed and what it replaces.
- Keep commits logical: a refactor and a behaviour change go in separate commits.

## Pull request checklist

- [ ] `npm test` and `npm run lint` pass on Node.js 20 and 22
- [ ] New behaviour has tests, including the failure path
- [ ] A workflow change passes `portal workflow check` and the workflow tests
- [ ] `npm run example` still passes
- [ ] The intake schema is unchanged, or changed in every repository that carries it
- [ ] README and `CHANGELOG.md` updated where behaviour changed
- [ ] No new runtime dependencies

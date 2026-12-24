# The ZotLit build

ZotLit uses [pdf.js-zotlit](https://github.com/aidenlx/pdf.js-zotlit), its fork of PDF.js, as the package `@zotlit/pdfjs`. A push of a tag `v*-zotlit.*` starts the workflow `.github/workflows/zotlit-package.yml`, which builds the package and puts it at `https://packages.zotlit.com/pdfjs/<commit SHA>.tgz`.

## Change PDF.js

1. Make a branch `zotlit/<name>` from the commit that the pin of `@zotlit/pdfjs` in `pnpm-workspace.yaml` of [zotlit-repo](https://github.com/aidenlx/zotlit-repo) names. Run `npm ci --ignore-scripts`.
2. Change the source. `PDFJSDev.test("ZOTLIT")` marks the code of our build only. Run `npx eslint` on the changed files.
3. Commit, then run `npx gulp zotlit-dist && node zotlit/pack.mjs`. This writes `build/pdfjs.tgz`.
4. To try the package before its tag, add `"@zotlit/pdfjs": "file:<absolute path of build/pdfjs.tgz>"` to `overrides` in `pnpm-workspace.yaml` of zotlit-repo and run `pnpm install`. The `catalog` there takes no file. Remove the line before you commit.
5. Push the branch. The workflow builds the package and does not publish it.
6. Add the next tag to the commit and push it: `git tag v<PDF.js version>-zotlit.<next number>`. Pin the address that the workflow prints, and run `pnpm install`.

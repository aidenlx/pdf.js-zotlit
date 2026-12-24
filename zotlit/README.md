# The ZotLit build

ZotLit uses [pdf.js-zotlit](https://github.com/aidenlx/pdf.js-zotlit), its fork of PDF.js, as the package `@zotlit/pdfjs`. A push of a tag `v*-zotlit.*` starts the workflow `.github/workflows/zotlit-package.yml`, which builds the package and puts it at `https://packages.zotlit.com/pdfjs/<commit SHA>.tgz`.

## Change PDF.js

1. Make a branch `zotlit/<name>` from the commit that the pin of `@zotlit/pdfjs` in `pnpm-workspace.yaml` of [zotlit-repo](https://github.com/aidenlx/zotlit-repo) names. Run `npm ci --ignore-scripts`.
2. Change the source. `PDFJSDev.test("ZOTLIT")` marks the code of our build only. Run `npx eslint` on the changed files.
3. Commit, then run `npx gulp zotlit-dist && node zotlit/pack.mjs`. This writes `build/zotlit-pdfjs-<version>.tgz`, and the same package as `build/pdfjs.tgz`.
4. To try the package before its tag, add `"@zotlit/pdfjs": "file:<absolute path of build/zotlit-pdfjs-<version>.tgz>"` to `overrides` in `pnpm-workspace.yaml` of zotlit-repo and run `pnpm install`. For each new build, commit first and name the new file: pnpm does not install a changed file with the same name again. The `catalog` there takes no file. Remove the line before you commit.
5. Push the branch. The workflow builds the package and does not publish it.
6. Add the next tag to the commit and push it: `git tag v<PDF.js version>-zotlit.<next number>`. Pin the address that the workflow prints, and run `pnpm install`.

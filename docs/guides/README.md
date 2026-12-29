# Download your financial documents

Use Firefox on a computer. Choose a private download location with enough space for your files. Keep the original PDFs and avoid sharing the folder or its contents in support requests.

## Set up Firefox

1. Open [Releases](https://github.com/bherila/firefox-statement-downloader-extension/releases) and check the version against your institution's guide. Under **Assets**, download the **firefox-statement-downloader-extension.zip** file. Leave it zipped. The automatically generated source archives require [a separate build step](../../README.md#temporary-installation).
2. In Firefox, open `about:debugging#/runtime/this-firefox`. Choose **Load Temporary Add-on…** and select the downloaded ZIP. Check that **Financial Statement Downloader** appears under **Temporary Extensions**.
3. Reload any institution tabs you already had open. Wait for the institution's page to finish loading.

Firefox unloads temporary extensions when it restarts. Keep the ZIP so you can repeat step 2. A different version or profile may save additional copies. Keep your existing archive until you have checked the new files.

## Choose your institution

- [UBS Wealth Management and One Source](ubs.md) covers the stock plan dashboard, historical statements, trade confirmations, notices, advices and tax reports.
- [All supported institutions and their coverage](../../README.md#provider-status) lists other providers. Repeat the steps for each institution you use.

## Don't see your institution?

[Request support for a bank or brokerage](https://github.com/bherila/firefox-statement-downloader-extension/issues/new?template=institution.md). This opens a **public** GitHub issue. You can check [existing requests](https://github.com/bherila/firefox-statement-downloader-extension/issues?q=is%3Aissue+label%3Aenhancement) first.

Only include the public institution name and the kinds of documents you want. Leave out names of people and employers, account information, balances, sign-in links, screenshots, browser logs and attachments.

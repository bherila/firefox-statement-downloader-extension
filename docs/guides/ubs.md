# Download UBS stock plan documents

These instructions cover the UBS Wealth Management stock plan portal, also called **UBS One Source**. The downloader saves PDFs to your computer. You do not need to connect a financial app.

## Open the downloader

1. [Set up Firefox](README.md#set-up-firefox). Use version **1.5.2** or later for the dashboard button. If a release with this version is unavailable, the [source build](../../README.md#temporary-installation) also works.
2. Sign in to UBS as usual and open your stock plan dashboard. Complete any verification prompts yourself.
3. Look for **Bulk download** near the bottom right of the stock plan panel. If you do not see it, use **Quick links → Statements** and look for **Bulk download** on the reports page. The panel should say **UBS WMA**.

## Find documents

Set **From** to the first month you want and leave **To** on today for the latest available history. The default begins in January ten years ago. Search up to eleven calendar years at a time. For a longer history, repeat with an earlier range.

Leave all available boxes checked for a complete search, or select the categories you need.

| Choice | What to expect |
| --- | --- |
| Statements | Completed months through the end date. A statement for the current month may only appear after month-end. |
| Confirmations and notices | Trade confirmations and related notices. A file named `undated` has no usable date in the listing. Open the PDF to check its trade date. |
| Transaction advices | Stock plan activity, which can include employee share purchases. Keep these alongside confirmations. |
| Tax reports | Whole tax years, even if you selected only part of a year. A form can be issued the following year. |

Select **Find documents**. The search checks every account UBS lists, including years outside the table on screen. An empty year does not end the search. Leave this tab open. Watch the category and year change as the search runs.

When the preview appears, review the file count and destination folders. Changing a date or category clears the preview, so select **Find documents** again after any change.

## Save and check your files

1. Select **Download** once. Stay signed in until you see **Finished**.
2. Check that downloaded, skipped and failed counts add up to the preview count. A skipped file means the downloader found evidence of an existing download. Investigate any failures.
3. Open Firefox Downloads and use **Show in Folder** or the folder icon. Look under `UBS/Account-…/`, then **Statements**, **Confirmations**, **Advices** or **Tax-Reports**, then the year. The account folder ends in the last four account characters. Keep the suffixes on same-day PDFs so they remain distinct.
4. Open a sample from each category. Compare the first and last dates and any apparent gaps with the UBS listing. Some years have no documents. The portal can only return records it still makes available.

## Resume an interrupted download

Use **Stop** to interrupt a run. If the session expires, sign back in, reopen **Bulk download**, choose the same range and categories, and run **Find documents** again to get fresh links. Review the preview and select **Download**. Leave the completed files in place and keep Firefox download history until you finish.

**Reset progress** clears the saved inventory for UBS and can cause duplicate downloads. It leaves files on disk. For a private checklist, use **Settings → Export download inventory as JSON** and keep the export with your archive.

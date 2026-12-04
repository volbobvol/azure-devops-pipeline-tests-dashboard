# How to run

1. Double-click index.html to open it in Edge or Chrome.
2. Enter your organization URL and personal access token (PAT), then **Connect**.
3. Select pipelines and dates, then **Apply**.

Nothing needs to be installed. Internet access is required to fetch new Azure DevOps data. The last saved snapshot can be viewed offline when browser storage is available. The Bootstrap stylesheet is loaded from a CDN; embedded styling keeps the dashboard readable offline.

To publish with GitHub Pages, configure Pages to deploy from the branch containing `index.html`, using the repository root as the source. Open the published Pages URL in Edge or Chrome.

Create a read-only PAT with **Project and Team: Read**, **Build: Read**, and **Test Management: Read**, and ensure your account can access the selected projects, builds and test results. The organization URL must have the form `https://dev.azure.com/organization`.

The summary shows the most recently completed pipeline run across the selected scope and its test counts. Older saved snapshots need a refresh to show those details. The chart counts distinct published test results (including attempts) by the owning pipeline build's local finish date, independently of build outcome. Each table row represents one test in one pipeline; its outcome is from the latest completed pipeline run in the selected period, or **Not run** if absent. Table rows are green for passed, red for failed, and gray for other outcomes. Test identity uses the automated test ID (or test case ID), storage, fully qualified automated name and displayed test title together; when IDs are missing, the remaining fields form the fallback. Publishers that omit suite or parameter details cannot always be distinguished.

Refresh retrieves the entire selected period again, including late-published results. Hourly refresh works while the page is open and authenticated; after sleep it performs one overdue refresh. Preset dates move with the local calendar. Optionally remembering the PAT uses an expiring host-only cookie only if the browser permits cookies for the page; otherwise the PAT stays in memory and must be entered again after reopening. Browser-readable cookies are not encrypted and are accessible to other pages on the same host, including other GitHub Pages sites on the same user or organization domain. Use **Forget PAT** on shared devices. The PAT is never saved in localStorage or IndexedDB.

| Problem | What to do |
| --- | --- |
| HTTP 401 | Update the PAT and retry; automatic retries pause until it is updated. |
| HTTP 403 | Check the named operation, PAT read scopes and project permissions; retry or update the PAT. |
| Network / CORS | Check network access and browser cross-origin rules for the page's origin; the previous snapshot remains visible. |

For a live comparison, select one pipeline and a range containing a known build. Open its build link and compare the published test results and outcomes with Azure DevOps' **Tests** tab; the dashboard counts individual published results, including multiple test runs and attempts.

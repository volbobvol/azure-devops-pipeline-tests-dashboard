# How to run

## Install Python

Install Python 3.10 or later from [python.org](https://www.python.org/downloads/). On Windows, select **Add Python to PATH** in the installer. Alternatively, install it with `winget install -e --id Python.Python.3.12`. Open a new terminal and check the installation with `py --version` (or `python --version`).

## Start the dashboard

1. If `.env` does not already exist, copy `.env.example` to `.env` in the project folder. Edit `.env` and set your trusted HTTPS organization or collection URL and read-only PAT:

   ```text
   AZURE_DEVOPS_ORGANIZATION=https://server.example.com/tfs/collection
   AZURE_DEVOPS_PAT=your-personal-access-token
   ```

   For Azure DevOps Services, use `https://dev.azure.com/organization`. Values may be unquoted or enclosed in single or double quotes. Restart the server after changing the file.
2. Open a terminal in this repository's folder and start the server:

   ```powershell
   py -3 server.py
   ```

   If `py` is unavailable, use `python server.py` (or `python3` on macOS/Linux).
3. Keep the terminal open and visit [http://localhost:8081/](http://localhost:8081/) in Edge or Chrome. The dashboard connects automatically; select pipelines and dates, then **Apply**. Press Ctrl+C in the terminal to stop the server.

The server uses only Python's standard library, listens on `127.0.0.1:8081`, and forwards read-only API requests only to the configured organization. It reads the PAT from `.env` and sends it only to that organization; it does not send the PAT to the browser or log it and does not follow redirects. The dashboard must be served by the Python server: opening the HTML file directly or hosting it on GitHub Pages cannot use the proxy. The server needs network access (and VPN, if applicable) to Azure DevOps; it validates HTTPS certificates.

To access it through ngrok, copy `policy.example.yaml` to `policy.yaml` if it does not already exist, and replace the example credentials with your own strong credentials. Start the server, run `ngrok http 8081 --traffic-policy-file policy.yaml`, and open the HTTPS URL provided by ngrok. Do not configure ngrok to rewrite the Host header. The local `policy.yaml` is ignored by Git; do not share or commit it.

**Security warning:** The server accepts requests for any host and has no user authentication. Anyone able to access the tunnel can use the configured PAT's read permissions to retrieve Azure DevOps data. Malicious websites may also access the local proxy through DNS rebinding, even without a tunnel. Restrict tunnel access with authentication and network controls, use a minimally scoped PAT, and run the server only when needed.

The `.env` file contains a plaintext secret: restrict access to your user account, do not share or commit it, and delete or rotate the PAT when no longer needed. `.env` is ignored by Git. Anyone with sufficient access to your computer can read the file or use the running local proxy. Legacy remembered PAT cookies are removed when the dashboard starts; if removal fails, delete them in browser settings.

The last saved snapshot can be viewed when the local server is running even if Azure DevOps is offline. The Bootstrap stylesheet is loaded from a CDN; the local stylesheet keeps the dashboard readable without it. Browser storage from an older file or GitHub Pages version is separate from localhost.

The page is in `index.html`; local styles and JavaScript are in `static/css/` and `static/js/`. The proxy serves only the explicitly listed dashboard assets and API endpoints.

Click any dashboard panel heading to collapse or expand it. Panels start expanded and can also be toggled with Enter or Space when the heading is focused. Collapsing a panel does not change its data or filters.

Create a read-only PAT with **Project and Team: Read**, **Build: Read**, and **Test Management: Read**, and ensure your account can access the selected projects, builds and test results. Enter only a trusted HTTPS server URL: the PAT is forwarded to that host.

Custom server URLs use REST API version 5.0 (Azure DevOps Server 2019 or later); Azure DevOps Services uses 7.1. The server must support PAT authentication. The local proxy avoids browser CORS restrictions but does not bypass network access or Azure DevOps permissions.

The summary counts passed and failed unique tests per pipeline using each test's latest execution in the selected period, not just results from the latest pipeline run. Its total duration sums those latest executions across all outcomes; it indicates when durations are missing and shows **N/A** if none are available. Execution timestamps are used to find the latest result, falling back to the test run timestamp and then the pipeline build finish time when needed. The summary also shows the most recently completed pipeline run across the selected scope and its test counts. Older saved snapshots need a refresh to show the latest-test summary and other newer details. The chart counts distinct published test results (including attempts) by the owning pipeline build's local finish date, independently of build outcome. Each table row represents one distinct test in one pipeline across the selected period and links to the latest completed pipeline run in that period. Average duration includes all results with a valid duration, including attempts and other outcomes. Success rate is passed results divided by passed plus failed results, including attempts; other outcomes are excluded. It is **N/A** when there are no passed or failed results. The success-rate cell ranges from light red at 0% to light green at 100%. Test identity uses the automated test ID (or test case ID), storage, fully qualified automated name and displayed test title together; when IDs are missing, the remaining fields form the fallback. Publishers that omit suite or parameter details cannot always be distinguished.

Row numbers follow the current filtered and sorted list across pages. Click a column heading to sort; the arrow marks the active column and points up for ascending or down for descending order. Click it again to reverse the order. **Last Run** shows each test's latest execution outcome, which may come from an earlier build than the linked latest build. Passed and failed outcomes use green and red text; other outcomes remain visible without those colors. Older snapshots need a refresh to show this column. Long test names show their end with an ellipsis at the beginning; hover over a name to see the full text. On narrow screens, scroll the table horizontally to reach all columns.

Refresh retrieves the selected period, reusing cached test-run lists and results as described below. Hourly refresh works while the page is open and connected; its countdown shows the time until the next refresh, or waiting when no refresh is scheduled. After sleep it performs one overdue refresh. Preset dates move with the local calendar. Preferences and the last snapshot are saved in browser storage; the PAT is not stored there.

## Sharing a dashboard

Copy the browser's address to share the current view. It contains the selected pipelines, release and dates, pending changes, panel expansion, searches, table sort and page, and auto-refresh setting. The link takes precedence over the recipient's saved preferences. Opening it automatically discovers pipelines and releases and fetches the displayed data; an unavailable pipeline, organization mismatch, or request failure is reported. If release discovery fails, the dashboard data is still fetched and the release error remains visible.

For a localhost link, each recipient must run this dashboard locally on port 8081, configure the same organization in their own `.env`, and have access to the selected pipelines and test data. `localhost` in the link refers to the recipient's computer. A tunnel link instead uses the server and PAT behind that tunnel; restrict access as described above. Release discovery also requires **Code: Read**. The link contains no PAT or test results, but does contain organization details and filter text, so share it accordingly. The view is stored in the URL fragment and is not sent to the server as part of the page request.

The applied date bounds and timezone are preserved when the link is opened, including for preset ranges. A later refresh recalculates preset dates using the recipient's local calendar. Results are fetched again rather than copied: changed Azure DevOps data, permissions, or local caches can produce different results. Individual timestamps are displayed in the recipient's local timezone.

## Local API cache

The server saves successful test-run lists scoped to a build (`test/runs?buildUri=...`) and individual test-run result pages (`test/runs/{id}/results`) in `cache/` beside `server.py`. The dashboard requests these only for completed builds. Each unique full upstream URL, including organization, query parameters, pagination and API version, gets one `.json` file. Filenames replace special characters with dashes, truncate the readable prefix for Windows path limits, and append a SHA-256 URL hash to avoid collisions. Files contain the URL, JSON response and continuation-token metadata; the PAT and authorization headers are not saved.

Subsequent matching requests read these files instead of contacting Azure DevOps, including after server restarts. Projects, pipelines, build lists and repository branches are always fetched live. Errors and malformed responses are not cached. Cache files are written atomically; unreadable or corrupt entries are reported in the server terminal and fetched again. Cache write failures are also reported without discarding a usable API response.

The server terminal logs a timestamped `Azure DevOps GET "URL"` line before every live API request, including requests that fail. Cache hits and local asset requests do not produce request log lines. Credentials are redacted; request headers and response bodies are not logged.

There is no automatic expiration. Late-published runs/results and corrections will not appear until you delete the affected JSON files (or the cache contents) and refresh. **Clear saved data** clears browser storage, not this server-side cache. Cached test data may be sensitive: restrict local access and do not share it. The folder is ignored by Git and cannot be downloaded through the local proxy.

## Releases

In **Dashboard selection**, select pipelines and click **Populate releases**. The dashboard reads each selected pipeline's latest completed build to identify its Azure Repos Git repository, then lists all branches matching `refs/heads/release/*` from those repositories, independently of the date range. Shared repositories are queried once and branch names are deduplicated. This requires **Code: Read** in addition to the PAT permissions above. Pipelines without completed builds are reported; unsupported repository types and API errors are shown explicitly. Repository discovery uses the build's primary repository, not additional checkout repositories.

Select a release and **Apply** to filter the summary, execution chart, and Tests table to builds from that exact branch. **All branches** preserves the unfiltered view, including non-release builds. The dropdown also includes releases found in loaded builds. Repository-discovered branches are saved for that organization and pipeline selection; click **Populate releases** again to update them. A selected release with no builds remains selected and shows an empty dashboard rather than silently switching branches. Populating releases does not load test results or change the applied dashboard.

**Statistics per release**, above Tests, compares all releases in the loaded pipelines and date range, regardless of the release filter. The gray line counts unique tests per pipeline within each release. Green and red count tests whose latest execution within that release passed or failed, using the same execution ordering as the summary. Other outcomes count toward unique tests only; tests not rerun in a later build retain their previous latest outcome. Releases with builds but no tests show zero. Releases are sorted naturally by branch name; hover over points or expand **Release values** for exact counts. Table-name filters do not affect these statistics.

Release selection and statistics are saved with preferences and the offline snapshot. Older snapshots require a refresh to discover releases and display the comparison chart.

| Problem | What to do |
| --- | --- |
| HTTP 400 | Check the server message and API version shown in the error. Remove sensitive information before sharing the message. |
| HTTP 401 | Update the PAT in `.env`, restart the server, and retry; automatic retries pause until then. |
| HTTP 403 | Check PAT scopes and project permissions. |
| HTTP 409 | The configured organization changed; reload the dashboard. |
| Connection failed | Start the Python server and open `http://localhost:8081/` or the tunnel URL, not the HTML file. Check whether port 8081 is already in use and whether the tunnel is running. |
| Dashboard client disconnected | A local request ended before its response was delivered. If the dashboard is still loading or shows an error, retry the operation. |
| HTTP 502 | Check network/VPN access, trusted TLS certificates and the server message. Redirects are not followed. |

For a live comparison, select one pipeline and a range containing a known build. Open its build link and compare the published test results and outcomes with Azure DevOps' **Tests** tab; the dashboard counts individual published results, including multiple test runs and attempts.

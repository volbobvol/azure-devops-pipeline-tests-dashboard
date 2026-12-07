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

The server uses only Python's standard library, listens on `127.0.0.1:8081`, and forwards read-only API requests only to the configured organization. It reads the PAT from `.env` and sends it only to that organization; it does not send the PAT to the browser or log it and does not follow redirects. The dashboard must be opened from the local server: opening the HTML file directly or hosting it on GitHub Pages cannot use the proxy. The server needs network access (and VPN, if applicable) to Azure DevOps; it validates HTTPS certificates.

The `.env` file contains a plaintext secret: restrict access to your user account, do not share or commit it, and delete or rotate the PAT when no longer needed. `.env` is ignored by Git. Anyone with sufficient access to your computer can read the file or use the running local proxy. Legacy remembered PAT cookies are removed when the dashboard starts; if removal fails, delete them in browser settings.

The last saved snapshot can be viewed when the local server is running even if Azure DevOps is offline. The Bootstrap stylesheet is loaded from a CDN; the local stylesheet keeps the dashboard readable without it. Browser storage from an older file or GitHub Pages version is separate from localhost.

The page is in `index.html`; local styles and JavaScript are in `static/css/` and `static/js/`. The proxy serves only the explicitly listed dashboard assets and API endpoints.

Create a read-only PAT with **Project and Team: Read**, **Build: Read**, and **Test Management: Read**, and ensure your account can access the selected projects, builds and test results. Enter only a trusted HTTPS server URL: the PAT is forwarded to that host.

Custom server URLs use REST API version 5.0 (Azure DevOps Server 2019 or later); Azure DevOps Services uses 7.1. The server must support PAT authentication. The local proxy avoids browser CORS restrictions but does not bypass network access or Azure DevOps permissions.

The summary counts passed and failed unique tests per pipeline using each test's latest execution in the selected period, not just results from the latest pipeline run. Its total duration sums those latest executions across all outcomes; it indicates when durations are missing and shows **N/A** if none are available. Execution timestamps are used to find the latest result, falling back to the test run timestamp and then the pipeline build finish time when needed. The summary also shows the most recently completed pipeline run across the selected scope and its test counts. Older saved snapshots need a refresh to show the latest-test summary and other newer details. The chart counts distinct published test results (including attempts) by the owning pipeline build's local finish date, independently of build outcome. Each table row represents one distinct test in one pipeline across the selected period and links to the latest completed pipeline run in that period. Average duration includes all results with a valid duration, including attempts and other outcomes. Success rate is passed results divided by passed plus failed results, including attempts; other outcomes are excluded. It is **N/A** when there are no passed or failed results. The success-rate cell ranges from light red at 0% to light green at 100%. Test identity uses the automated test ID (or test case ID), storage, fully qualified automated name and displayed test title together; when IDs are missing, the remaining fields form the fallback. Publishers that omit suite or parameter details cannot always be distinguished.

Row numbers follow the current filtered and sorted list across pages. **Last Run** shows each test's latest execution outcome, which may come from an earlier build than the linked latest build. Passed and failed outcomes use green and red text; other outcomes remain visible without those colors. Older snapshots need a refresh to show this column. Hover over a test name to see its full text when it is truncated. On narrow screens, scroll the table horizontally to reach all columns.

Refresh retrieves the entire selected period again, including late-published results. Hourly refresh works while the page is open and connected; its countdown shows the time until the next refresh, or waiting when no refresh is scheduled. After sleep it performs one overdue refresh. Preset dates move with the local calendar. Preferences and the last snapshot are saved in browser storage; the PAT is not stored there.

| Problem | What to do |
| --- | --- |
| HTTP 400 | Check the server message and API version shown in the error. Remove sensitive information before sharing the message. |
| HTTP 401 | Update the PAT in `.env`, restart the server, and retry; automatic retries pause until then. |
| HTTP 403 | Check PAT scopes and project permissions. |
| HTTP 409 | The configured organization changed; reload the dashboard. |
| Local connection failed | Start the Python server and open `http://localhost:8081/`, not the HTML file. Check whether port 8081 is already in use. |
| Dashboard client disconnected | A local request ended before its response was delivered. If the dashboard is still loading or shows an error, retry the operation. |
| HTTP 502 | Check network/VPN access, trusted TLS certificates and the server message. Redirects are not followed. |

For a live comparison, select one pipeline and a range containing a known build. Open its build link and compare the published test results and outcomes with Azure DevOps' **Tests** tab; the dashboard counts individual published results, including multiple test runs and attempts.

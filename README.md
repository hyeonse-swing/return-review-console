# Return Review Console

[한국어](https://github.com/hyeonse-swing/return-review-console/blob/main/README.ko.md) · [Web demo](https://return-desk.hyeonse.dev) · [QA Suite Hub](https://qa.hyeonse.dev/) · [npm package](https://www.npmjs.com/package/@ihyeon/return-review-console) · [GitHub](https://github.com/hyeonse-swing/return-review-console)

Review synthetic returns in a local browser app. Approve a pending return directly, or put it on hold with a reason. Another reviewer can inspect that reason and approve or reject it. The console includes six sample returns, a two-reviewer conflict scenario, and a review history that survives a restart. It runs standalone; see the [@ihyeon QA Suite compatibility hub](https://qa.hyeonse.dev/) for how its optional `qa:pr` flow pairs the `@ihyeon` packages.

### Try the web demo

Open the [Return Desk demo](https://return-desk.hyeonse.dev/?lang=en) in your browser. The demo uses sample returns and stores review history in this browser. To see an approval conflict, open the same pending return in two tabs of the same browser profile and select a different reviewer in each tab. **Reset demo** restores the samples. The npm version below runs a local server and saves its history to SQLite.

### Start from npm

Use Node.js 22.13 or later. Run the command and open the address printed in your terminal. The default port is `4332`. Use `--port 0` to choose an available port.

```sh
npx --yes @ihyeon/return-review-console@latest
```

The CLI and printed startup URL default to Korean when your system locale (`LC_ALL`, `LC_MESSAGES`, `LANG`, or runtime locale) is Korean, and English otherwise. Pass `--lang ko` or `--lang en` to override it, or use the language selector in the interface at any time. For a fresh set of sample returns, supply a new `--data-dir`. The same directory preserves approval records and information used to replay an approval request. Use synthetic data for the exercises.

```sh
npx --yes @ihyeon/return-review-console@latest --lang en --data-dir ./return-review-data --port 0
npx --yes @ihyeon/return-review-console@latest --help
```

To embed the local server programmatically from Node.js (ESM or Node `>=22.13.0` `require()`), import `createReturnServer`:

```js
import { createReturnServer } from '@ihyeon/return-review-console';

const server = createReturnServer({ databasePath: '/absolute/path/console.sqlite' });
server.listen(0, '127.0.0.1');
```

### Try a conflicting approval

1. Open the running app in two tabs and select `RET-2418` in both. Choose **Minseo** in one tab and **Jihoon** in the other.
2. Open **Approve return** in both tabs and enter different notes. Choose **Confirm approval** in Minseo’s tab first.
3. Choose **Confirm approval** in Jihoon’s tab. The console shows that another reviewer completed the return and keeps Jihoon’s draft in that tab. Choose **Close and view history** to see the single recorded approval.

The server compares `If-Match` with the ETag from `GET /api/returns/:id` and returns `412` with the latest record to a stale editor. ETags include a durable data-folder identity, so clients should pass the complete ETag unchanged. An old version-only ETag can replay a matching saved receipt, but cannot start a new decision. If an approval response is lost, use **Check approval result** to retry the same request. The console keeps that request when you reload the same tab. A request that was already committed returns its saved response, even after a server restart.

Drafts and pending decisions saved by this version belong to one data folder. If you have a memo from an older version of the console, it appears separately as a read-only memo. Check the data folder before copying it into a new decision.

### Back up and restore data

Create a consistent SQLite backup while the local console is running, then restore it into a new data directory.

```sh
npx --yes @ihyeon/return-review-console@latest backup --data-dir ./return-review-data --out ./return-review-backup.sqlite --lang en
npx --yes @ihyeon/return-review-console@latest restore --from ./return-review-backup.sqlite --data-dir ./restored-review-data --lang en
```

The backup includes saved decisions and the receipts used to answer a retried request. To back up a legacy SQLite workspace before upgrading, run the backup command before starting the new console. Use a new backup filename and a new directory for each restore. Start the console with `--data-dir ./restored-review-data` to open and, when needed, migrate the restored copy.

### Hold and reinspect

Open a pending return, choose **Put on hold**, and enter a reason. The record moves to **Awaiting reinspection**. Another reviewer can read the hold reason in the list and history, then choose **Approve after reinspection** or **Reject return**. Rejection requires a reason. Both decisions close the record. The list filters and counts include pending, held, approved, and rejected records. A stale editor sees the latest record and keeps their draft.

Use **Copy visible return IDs** above the return list to copy only the IDs shown by its search and status filters, one per line in list order. The button is unavailable while the list loads, fails, or has no matches. If clipboard access fails, select the same IDs in the read-only field and copy them manually.

Use **Copy activity history** in a return's details to copy its ID, current status, and dated decisions with reviewer names and notes. If clipboard access is blocked, select the same text in the read-only field below the button and copy it manually.

The HTTP API uses `POST /api/returns/:id/hold`, `/reapprove`, and `/reject` with the same `If-Match` and optional `Idempotency-Key` as the existing direct approval endpoint. Request IDs bind to the decision, record, prior version, reviewer, and note. Previous SQLite records and approval receipts remain readable. The demo stores decisions in IndexedDB and keeps them across reloads in the same browser profile.

The **Returns awaiting reinspection** table shows held records. Use the received-date heading to sort by date, with return ID breaking ties. Select one record with its checkbox, then move between pages to keep that selection. **Open details** opens a record without changing the checkbox selection. When a selected record is completed, the selection clears on refresh. Each page shows two records so the paging behavior is visible with three held samples.

### Assign a held return

The held list opens in intake order. Select **Held since** to see which return has waited longest for reinspection. Select it again to reverse the order. Assigning or unassigning a reviewer preserves the original hold time. Returns with no recorded hold time appear last in either direction.

Choose **Unassigned** above the held list to find your next return. Open a return and choose **Assign to me** to take it off that list. It appears there again when you choose **Unassign**. Select the active filter again to see all held returns.

The held-list assignment filter and sort order stay in this tab for each data folder and reviewer. Reloading fetches the latest returns and opens the first page with those choices. Switching data folders or reviewers restores each one's choices separately.

Open a held return and choose **Assign to me**. The current reviewer appears in its details and the held list. Use **Assigned to me** above that list to see your held returns. The assigned reviewer can choose **Unassign** so another reviewer can take it. Assignment tracks work in progress. Review decisions follow the existing rules, including when another reviewer makes the final decision. A final decision clears the assignment and removes the return from the held list.

To try a conflict, open the same held return in two tabs and choose a different reviewer in each. Both tabs can press **Assign to me**. One request succeeds; the other receives the current assignment and can see the winning reviewer. Reload either tab to check persistence. The browser demo stores assignments in IndexedDB within the same browser profile, while the npm app stores them in SQLite across restarts.

The local API accepts `POST /api/returns/:id/assign` and `/unassign` with a JSON `reviewer`, the current `If-Match` ETag, and an `Idempotency-Key` UUID. A stale version returns `412` with the current record. A retry with the same key and request fields returns the saved result with one history event. Older records without an `assignee` are unassigned.

### Compatibility

- **Node.js**: `>=22.13.0` (required for the built-in `node:sqlite` module). Running the CLI on older Node.js versions exits non-zero with a localized requirement message before creating data files. The package `exports` entry (`@ihyeon/return-review-console`) supports ESM `import`, Node `>=22.13.0` `require()`, and bundled TypeScript `.d.ts` declarations.
- **Operating systems**: Verified on macOS, Linux, and Windows, including data and backup paths containing Korean characters and spaces.
- **Browsers**: Verified on Chromium, Firefox, and WebKit across desktop and mobile viewports.
- **Data folders & backups**: Existing SQLite data directories (including pre-reinspection 0.1.x records and approval receipts) and snapshots remain readable. Restores validate record and receipt payloads before activating a new directory.
- **Not verified**: Node.js versions below `22.13.0` (unsupported), physical iOS/Android mobile browsers, and screen reader spoken output (accessibility checks cover accessible names, roles, and keyboard focus).

The server binds to the local loopback interface. The package is released under the MIT license and includes notices for bundled dependencies.

## Privacy and retention

Use fictional notes. The app blocks recognized contact details and credentials in new notes. Drafts, receipts, exported history, backups and the demo database may contain other text. Reset the demo and remove unneeded local backups separately. Error collection is off by default. Explicit QA mode keeps up to 64 batches of local network failure diagnostics in memory until eviction or shutdown.

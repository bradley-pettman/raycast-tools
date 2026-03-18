# My Pull Requests

A Raycast extension that shows your open GitHub pull requests with CI status, review state, and quick actions — all from your launcher.

## Prerequisites

- [Raycast](https://raycast.com/) installed
- [GitHub CLI (`gh`)](https://cli.github.com/) installed and authenticated:
  ```sh
  brew install gh
  gh auth login
  ```
- [Node.js](https://nodejs.org/) (v18+)

## Installation

1. Clone this repo:
   ```sh
   git clone https://github.com/your-username/raycast-tools.git
   cd raycast-tools
   ```

2. Install dependencies:
   ```sh
   npm install
   ```

3. Build and link the extension to Raycast:
   ```sh
   npm run dev
   ```
   This opens Raycast with the extension loaded in development mode. You can also run `npm run build` to build without launching dev mode.

4. Open Raycast and search for **"My Pull Requests"**.

## Features

### Filter modes

Use the dropdown next to the search bar to switch between:

- **My PRs** — pull requests you authored
- **Review Requests** — pull requests where you've been requested as a reviewer
- **All** — both combined

### List view

Each PR row shows:
- CI status icon (green check, red X, yellow clock)
- PR title (truncated to 50 chars)
- PR number, branch name (and author for review requests)
- Review status and last updated time

### Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Enter` | Open PR in GitHub |
| `Cmd+D` | Toggle detail panel |
| `Cmd+W` | Go to workflow run |
| `Cmd+C` | Copy PR URL |
| `Cmd+Shift+C` | Copy branch name |
| `Cmd+Shift+O` | Open Files Changed (review requests) |
| `Cmd+F` | Rerun failed CI jobs (when CI failed) |
| `Cmd+Shift+F` | Rerun all CI jobs (when CI failed) |
| `Cmd+Shift+R` | Re-request review (when changes requested) |
| `Cmd+R` | Refresh |

### Detail panel

Press `Cmd+D` to toggle a split-pane detail view showing branch, CI status, review state, diff stats, reviewers, and timestamps.

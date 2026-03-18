import {
  List,
  ActionPanel,
  Action,
  Icon,
  Color,
  showToast,
  Toast,
  Alert,
  confirmAlert,
  open,
} from "@raycast/api";
import { useCachedPromise } from "@raycast/utils";
import React from "react";
import { ghGraphQL, ghRest, ghRestPost, ghRestPostJson, handleGhError } from "./gh";

// ── Types ────────────────────────────────────────────────────────────

type FilterMode = "mine" | "review" | "all";

interface StatusCheckRollup {
  state: "SUCCESS" | "FAILURE" | "PENDING" | "ERROR";
}

interface Commit {
  statusCheckRollup: StatusCheckRollup | null;
}

interface CommitNode {
  commit: Commit;
}

interface ReviewRequest {
  requestedReviewer: {
    login?: string;
    slug?: string;
  } | null;
}

interface PullRequest {
  number: number;
  title: string;
  url: string;
  headRefName: string;
  author: { login: string };
  repository: {
    nameWithOwner: string;
  };
  isDraft: boolean;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  reviewDecision: string | null;
  reviewRequests: {
    nodes: ReviewRequest[];
  };
  latestReviews: {
    nodes: {
      author: { login: string };
      state: string;
    }[];
  };
  commits: {
    nodes: CommitNode[];
  };
}

interface GraphQLResponse {
  data: {
    search: {
      nodes: PullRequest[];
    };
  };
}

interface WorkflowRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string;
  created_at: string;
}

interface WorkflowRunsResponse {
  total_count: number;
  workflow_runs: WorkflowRun[];
}

// ── Helpers ──────────────────────────────────────────────────────────

function ciStatus(pr: PullRequest): { icon: Icon; tint: Color; label: string; isFailed: boolean } {
  const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;

  if (!rollup) {
    return { icon: Icon.CircleDisabled, tint: Color.SecondaryText, label: "No checks", isFailed: false };
  }

  switch (rollup.state) {
    case "SUCCESS":
      return { icon: Icon.CheckCircle, tint: Color.Green, label: "Checks passed", isFailed: false };
    case "FAILURE":
    case "ERROR":
      return { icon: Icon.XMarkCircle, tint: Color.Red, label: "Checks failed", isFailed: true };
    case "PENDING":
      return { icon: Icon.Clock, tint: Color.Yellow, label: "Checks running", isFailed: false };
    default:
      return { icon: Icon.QuestionMarkCircle, tint: Color.SecondaryText, label: rollup.state, isFailed: false };
  }
}

function hasOpenReviewRequests(pr: PullRequest): boolean {
  return (pr.reviewRequests?.nodes ?? []).some((req) => req.requestedReviewer?.login || req.requestedReviewer?.slug);
}

function needsReRequestAction(pr: PullRequest): boolean {
  return pr.reviewDecision === "CHANGES_REQUESTED" && !hasOpenReviewRequests(pr);
}

function reviewIcon(pr: PullRequest): { icon: Icon; tint: Color; label: string } {
  switch (pr.reviewDecision) {
    case "APPROVED":
      return { icon: Icon.Checkmark, tint: Color.Green, label: "Approved" };
    case "CHANGES_REQUESTED":
      if (hasOpenReviewRequests(pr)) {
        return { icon: Icon.Clock, tint: Color.Yellow, label: "Re-review requested" };
      }
      return { icon: Icon.ExclamationMark, tint: Color.Orange, label: "Changes requested" };
    case "REVIEW_REQUIRED":
      return { icon: Icon.Person, tint: Color.Yellow, label: "Review required" };
    default:
      return { icon: Icon.Person, tint: Color.SecondaryText, label: "No reviews" };
  }
}

function timeAgo(dateStr: string): string {
  const seconds = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// ── Data Fetching ────────────────────────────────────────────────────

const PR_FIELDS = `
  number
  title
  url
  headRefName
  author { login }
  repository { nameWithOwner }
  isDraft
  createdAt
  updatedAt
  additions
  deletions
  reviewDecision
  reviewRequests(first: 10) {
    nodes {
      requestedReviewer {
        ... on User { login }
        ... on Team { slug }
      }
    }
  }
  latestReviews(first: 10) {
    nodes {
      author { login }
      state
    }
  }
  commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup {
          state
        }
      }
    }
  }
`;

const MY_PRS_QUERY = `
  query {
    search(query: "is:pr is:open author:@me sort:updated-desc", type: ISSUE, first: 30) {
      nodes {
        ... on PullRequest {
          ${PR_FIELDS}
        }
      }
    }
  }
`;

const REVIEW_REQUESTS_QUERY = `
  query {
    search(query: "is:pr is:open review-requested:@me sort:updated-desc", type: ISSUE, first: 30) {
      nodes {
        ... on PullRequest {
          ${PR_FIELDS}
        }
      }
    }
  }
`;

async function fetchMyPRs(): Promise<PullRequest[]> {
  try {
    const response = await ghGraphQL<GraphQLResponse>(MY_PRS_QUERY);
    return response.data.search.nodes.filter((n) => n.number);
  } catch (error: unknown) {
    handleGhError(error);
  }
}

async function fetchReviewRequests(): Promise<PullRequest[]> {
  try {
    const response = await ghGraphQL<GraphQLResponse>(REVIEW_REQUESTS_QUERY);
    return response.data.search.nodes.filter((n) => n.number);
  } catch (error: unknown) {
    handleGhError(error);
  }
}

// ── Workflow Rerun Helpers ───────────────────────────────────────────

async function findLatestWorkflowRun(
  repo: string,
  branch: string,
  workflowName?: string
): Promise<WorkflowRun | null> {
  try {
    // Fetch recent workflow runs for this branch
    const response = await ghRest<WorkflowRunsResponse>(
      `/repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=10`
    );

    if (response.workflow_runs.length === 0) return null;

    // If a specific workflow name is given, try to match it (case-insensitive, partial match)
    if (workflowName) {
      const match = response.workflow_runs.find((run) =>
        run.name.toLowerCase().includes(workflowName.toLowerCase())
      );
      if (match) return match;
    }

    // Otherwise return the most recent failed/errored run
    const failed = response.workflow_runs.find(
      (run) => run.conclusion === "failure" || run.conclusion === "action_required"
    );
    return failed || response.workflow_runs[0];
  } catch {
    return null;
  }
}

async function rerunFailedJobs(repo: string, runId: number): Promise<void> {
  await ghRestPost(`/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`);
}

async function rerunAllJobs(repo: string, runId: number): Promise<void> {
  await ghRestPost(`/repos/${repo}/actions/runs/${runId}/rerun`);
}

// ── Rerun Action Handlers ───────────────────────────────────────────

async function handleRerunFailed(pr: PullRequest) {
  const toast = await showToast({ style: Toast.Style.Animated, title: "Finding workflow run..." });
  try {
    const repo = pr.repository.nameWithOwner;
    const run = await findLatestWorkflowRun(repo, pr.headRefName, "Dev-to-PR");

    if (!run) {
      toast.style = Toast.Style.Failure;
      toast.title = "No workflow run found";
      toast.message = `No runs found for branch ${pr.headRefName}`;
      return;
    }

    toast.title = `Rerunning failed jobs...`;
    toast.message = `${run.name} #${run.id}`;

    await rerunFailedJobs(repo, run.id);

    toast.style = Toast.Style.Success;
    toast.title = "Rerun started";
    toast.message = `Failed jobs in "${run.name}" are rerunning`;
  } catch (error: unknown) {
    toast.style = Toast.Style.Failure;
    toast.title = "Rerun failed";
    toast.message = error instanceof Error ? error.message : String(error);
  }
}

async function handleRerunAll(pr: PullRequest) {
  const confirmed = await confirmAlert({
    title: "Rerun All Jobs?",
    message: `This will rerun all jobs for the latest workflow on "${pr.headRefName}". Continue?`,
    primaryAction: { title: "Rerun All", style: Alert.ActionStyle.Destructive },
  });

  if (!confirmed) return;

  const toast = await showToast({ style: Toast.Style.Animated, title: "Finding workflow run..." });
  try {
    const repo = pr.repository.nameWithOwner;
    const run = await findLatestWorkflowRun(repo, pr.headRefName, "Dev-to-PR");

    if (!run) {
      toast.style = Toast.Style.Failure;
      toast.title = "No workflow run found";
      toast.message = `No runs found for branch ${pr.headRefName}`;
      return;
    }

    toast.title = `Rerunning all jobs...`;
    toast.message = `${run.name} #${run.id}`;

    await rerunAllJobs(repo, run.id);

    toast.style = Toast.Style.Success;
    toast.title = "Rerun started";
    toast.message = `All jobs in "${run.name}" are rerunning`;
  } catch (error: unknown) {
    toast.style = Toast.Style.Failure;
    toast.title = "Rerun failed";
    toast.message = error instanceof Error ? error.message : String(error);
  }
}

// ── Go to Workflow Helper ────────────────────────────────────────────

async function handleGoToWorkflow(pr: PullRequest) {
  const toast = await showToast({ style: Toast.Style.Animated, title: "Finding workflow..." });
  try {
    const repo = pr.repository.nameWithOwner;
    const run = await findLatestWorkflowRun(repo, pr.headRefName, "Dev-to-PR");

    if (!run) {
      toast.style = Toast.Style.Success;
      toast.title = "Opening checks tab";
      await open(`${pr.url}/checks`);
      return;
    }

    toast.style = Toast.Style.Success;
    toast.title = run.name;
    toast.message = run.status === "completed" ? `Conclusion: ${run.conclusion}` : `Status: ${run.status}`;
    await open(run.html_url);
  } catch (error: unknown) {
    toast.style = Toast.Style.Failure;
    toast.title = "Failed to find workflow";
    toast.message = error instanceof Error ? error.message : String(error);
  }
}

// ── Re-request Review Helper ─────────────────────────────────────────

function getReviewers(pr: PullRequest): string[] {
  const reviewers = new Set<string>();

  // Pending review requests (users/teams already requested)
  for (const req of pr.reviewRequests?.nodes ?? []) {
    const login = req.requestedReviewer?.login || req.requestedReviewer?.slug;
    if (login) reviewers.add(login);
  }

  // People who already reviewed (so we can re-request)
  for (const rev of pr.latestReviews?.nodes ?? []) {
    if (rev.author?.login) reviewers.add(rev.author.login);
  }

  return Array.from(reviewers);
}

async function handleReRequestReview(pr: PullRequest) {
  const reviewers = getReviewers(pr);

  if (reviewers.length === 0) {
    await showToast({
      style: Toast.Style.Failure,
      title: "No reviewers found",
      message: "This PR has no reviewers to re-request",
    });
    return;
  }

  const toast = await showToast({
    style: Toast.Style.Animated,
    title: "Re-requesting review...",
    message: reviewers.join(", "),
  });

  try {
    const repo = pr.repository.nameWithOwner;
    await ghRestPostJson(`/repos/${repo}/pulls/${pr.number}/requested_reviewers`, {
      reviewers: reviewers,
    });

    toast.style = Toast.Style.Success;
    toast.title = "Review re-requested";
    toast.message = reviewers.join(", ");
  } catch (error: unknown) {
    toast.style = Toast.Style.Failure;
    toast.title = "Re-request failed";
    toast.message = error instanceof Error ? error.message : String(error);
  }
}

// ── Component ────────────────────────────────────────────────────────

export default function Command() {
  const [filter, setFilter] = React.useState<FilterMode>("mine");
  const [showDetail, setShowDetail] = React.useState(false);

  const { data: myPRs, isLoading: loadingMine, revalidate: revalidateMine, error: errorMine } = useCachedPromise(
    fetchMyPRs,
    [],
    { keepPreviousData: true }
  );
  const { data: reviewPRs, isLoading: loadingReview, revalidate: revalidateReview, error: errorReview } =
    useCachedPromise(fetchReviewRequests, [], { keepPreviousData: true });

  const isLoading = loadingMine || loadingReview;
  const revalidate = () => {
    revalidateMine();
    revalidateReview();
  };
  const error = errorMine || errorReview;

  if (error) {
    showToast({ style: Toast.Style.Failure, title: "Error", message: error.message });
  }

  // Deduplicate: exclude from review list any PRs I authored (overlap edge case)
  const myUrls = new Set((myPRs ?? []).map((pr) => pr.url));
  const dedupedReviewPRs = (reviewPRs ?? []).filter((pr) => !myUrls.has(pr.url));

  // Collect active items based on filter
  const activePRs: { pr: PullRequest; isReviewRequest: boolean }[] = [];
  if (filter === "mine" || filter === "all") {
    for (const pr of myPRs ?? []) {
      activePRs.push({ pr, isReviewRequest: false });
    }
  }
  if (filter === "review" || filter === "all") {
    for (const pr of dedupedReviewPRs) {
      activePRs.push({ pr, isReviewRequest: true });
    }
  }

  // Group into sections
  const grouped = new Map<string, { pr: PullRequest; isReviewRequest: boolean }[]>();
  for (const item of activePRs) {
    const repo = item.pr.repository.nameWithOwner;
    const key = filter === "all" ? `${item.isReviewRequest ? "Review Requests" : "My PRs"} · ${repo}` : repo;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(item);
  }

  // Sort so "My PRs" sections come before "Review Requests" in "all" mode
  const entries = Array.from(grouped.entries());
  if (filter === "all") {
    entries.sort((a, b) => {
      const aIsReview = a[0].startsWith("Review");
      const bIsReview = b[0].startsWith("Review");
      if (aIsReview !== bIsReview) return aIsReview ? 1 : -1;
      return 0;
    });
  }

  const sections = entries.map(([sectionTitle, items]) => {
    const sectionSubtitle = items[0].isReviewRequest
      ? `${items.length} to review`
      : `${items.length} open`;

    const listItems = items.map(({ pr, isReviewRequest }) => {
      const ci = ciStatus(pr);
      const review = reviewIcon(pr);
      const reviewers = getReviewers(pr);

      const detailMd = [
        `# ${pr.title}`,
        ``,
        `| | |`,
        `|---|---|`,
        ...(isReviewRequest ? [`| **Author** | @${pr.author.login} |`] : []),
        `| **Branch** | \`${pr.headRefName}\` |`,
        `| **CI** | ${ci.label} |`,
        `| **Review** | ${review.label} |`,
        `| **Diff** | +${pr.additions} / -${pr.deletions} |`,
        ...(reviewers.length > 0 ? [`| **Reviewers** | ${reviewers.join(", ")} |`] : []),
        `| **Updated** | ${timeAgo(pr.updatedAt)} |`,
        `| **Created** | ${timeAgo(pr.createdAt)} |`,
        ...(pr.isDraft ? [`| **Status** | Draft |`] : []),
      ].join("\n");

      const itemSubtitle = isReviewRequest
        ? `#${pr.number}  @${pr.author.login}  ·  ${pr.headRefName}`
        : `#${pr.number}  ${pr.headRefName}`;

      return (
        <List.Item
          key={pr.url}
          icon={{ source: ci.icon, tintColor: ci.tint }}
          title={pr.title.length > 50 ? pr.title.slice(0, 50) + "…" : pr.title}
          subtitle={itemSubtitle}
          accessories={
            showDetail
              ? undefined
              : [
                  ...(pr.isDraft ? [{ tag: { value: "Draft", color: Color.SecondaryText } }] : []),
                  { icon: { source: review.icon, tintColor: review.tint }, tooltip: review.label },
                  { text: timeAgo(pr.updatedAt), tooltip: `Updated ${pr.updatedAt}` },
                ]
          }
          detail={showDetail ? <List.Item.Detail markdown={detailMd} /> : undefined}
          actions={
            <ActionPanel>
              <ActionPanel.Section title="Navigation">
                <Action.OpenInBrowser url={pr.url} title="Open in GitHub" />
                {isReviewRequest && (
                  <Action.OpenInBrowser
                    url={`${pr.url}/files`}
                    title="Open Files Changed"
                    shortcut={{ modifiers: ["cmd", "shift"], key: "o" }}
                  />
                )}
                <Action
                  title="Go to Workflow"
                  icon={{ source: Icon.Hammer, tintColor: ci.tint }}
                  shortcut={{ modifiers: ["cmd"], key: "w" }}
                  onAction={() => handleGoToWorkflow(pr)}
                />
                <Action.CopyToClipboard
                  content={pr.url}
                  title="Copy URL"
                  shortcut={{ modifiers: ["cmd"], key: "c" }}
                />
                <Action.CopyToClipboard
                  content={pr.headRefName}
                  title="Copy Branch Name"
                  shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
                />
                <Action
                  title={showDetail ? "Hide Details" : "Show Details"}
                  icon={showDetail ? Icon.EyeDisabled : Icon.Eye}
                  shortcut={{ modifiers: ["cmd"], key: "d" }}
                  onAction={() => setShowDetail((v) => !v)}
                />
              </ActionPanel.Section>

              {ci.isFailed && (
                <ActionPanel.Section title="Rerun CI">
                  <Action
                    title="Rerun Failed Jobs"
                    icon={{ source: Icon.RotateAntiClockwise, tintColor: Color.Orange }}
                    shortcut={{ modifiers: ["cmd"], key: "f" }}
                    onAction={() => handleRerunFailed(pr)}
                  />
                  <Action
                    title="Rerun All Jobs"
                    icon={{ source: Icon.ArrowClockwise, tintColor: Color.Red }}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "f" }}
                    onAction={() => handleRerunAll(pr)}
                  />
                </ActionPanel.Section>
              )}

              {needsReRequestAction(pr) && (
                <ActionPanel.Section title="Review">
                  <Action
                    title="Re-Request Review"
                    icon={{ source: Icon.Bubble, tintColor: Color.Purple }}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "r" }}
                    onAction={() => handleReRequestReview(pr)}
                  />
                </ActionPanel.Section>
              )}

              <ActionPanel.Section>
                <Action
                  title="Refresh"
                  icon={Icon.ArrowClockwise}
                  shortcut={{ modifiers: ["cmd"], key: "r" }}
                  onAction={revalidate}
                />
              </ActionPanel.Section>
            </ActionPanel>
          }
        />
      );
    });

    return (
      <List.Section key={sectionTitle} title={sectionTitle} subtitle={sectionSubtitle}>
        {listItems}
      </List.Section>
    );
  });

  const totalCount =
    filter === "mine"
      ? (myPRs?.length ?? 0)
      : filter === "review"
        ? dedupedReviewPRs.length
        : (myPRs?.length ?? 0) + dedupedReviewPRs.length;

  const emptyView =
    !isLoading && totalCount === 0 ? (
      <List.EmptyView
        icon={filter === "review" ? Icon.Person : Icon.CheckCircle}
        title={filter === "review" ? "No review requests" : "No open pull requests"}
        description={
          filter === "review"
            ? "No one has requested your review."
            : "You don't have any open PRs right now."
        }
      />
    ) : null;

  return (
    <List
      isLoading={isLoading}
      isShowingDetail={showDetail}
      searchBarPlaceholder="Filter pull requests..."
      searchBarAccessory={
        <List.Dropdown tooltip="Filter" storeValue onChange={(val) => setFilter(val as FilterMode)}>
          <List.Dropdown.Item title="My PRs" value="mine" />
          <List.Dropdown.Item title="Review Requests" value="review" />
          <List.Dropdown.Item title="All" value="all" />
        </List.Dropdown>
      }
    >
      {sections}
      {emptyView}
    </List>
  );
}

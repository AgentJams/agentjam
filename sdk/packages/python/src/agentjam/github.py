"""GitHub: OAuth app and GitHub App connections, plus triggers and webhooks for repository activity."""

from agentjam._github import (
    GitHubIssueAssignedData,
    GitHubMergedPullRequestData,
    GitHubPullRequestData,
    construct_github_app_profile,
    github_app_connection,
    github_connection,
    github_profile,
    github_triggers,
    github_webhooks,
)
from agentjam._github_events import GitHubEventData, GitHubEventName, read_github_event

__all__ = [
    "GitHubEventData",
    "GitHubEventName",
    "GitHubIssueAssignedData",
    "GitHubMergedPullRequestData",
    "GitHubPullRequestData",
    "construct_github_app_profile",
    "github_app_connection",
    "github_connection",
    "github_profile",
    "github_triggers",
    "github_webhooks",
    "read_github_event",
]

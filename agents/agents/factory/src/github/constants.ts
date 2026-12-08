export const GITHUB_API_URL = "https://api.github.com";

export const GITHUB_GRAPHQL_URL = "https://api.github.com/graphql";

export const GITHUB_API_VERSION = "2022-11-28";

export const REPOSITORY_PATTERN = /^[\w.-]+\/[\w.-]+$/;

export const ISSUE_URL_PATTERN =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/;

export const PULL_REQUEST_URL_PATTERN =
  /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/;

export const ISSUE_ASSIGNED_TRIGGER_NAME = "issue_assigned";

export const ISSUE_POLL_INTERVAL_MINUTES = 1;

export const ISSUE_COMMENTS_PAGE_SIZE = 50;

export const GITHUB_PAGE_SIZE = 100;

export const MAX_ISSUE_TITLE_CHARS = 120;

export const PROJECT_STATUS_FIELD_QUERY = `
  query ($owner: String!, $number: Int!, $field: String!) {
    repositoryOwner(login: $owner) {
      ... on ProjectV2Owner {
        projectV2(number: $number) {
          id
          field(name: $field) {
            ... on ProjectV2SingleSelectField { id options { id name } }
          }
        }
      }
    }
  }
`;

export const ADD_PROJECT_ITEM_MUTATION = `
  mutation ($project: ID!, $content: ID!) {
    addProjectV2ItemById(input: { projectId: $project, contentId: $content }) {
      item { id }
    }
  }
`;

export const SET_PROJECT_ITEM_STATUS_MUTATION = `
  mutation ($project: ID!, $item: ID!, $field: ID!, $option: String!) {
    updateProjectV2ItemFieldValue(
      input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }
    ) {
      projectV2Item { id }
    }
  }
`;

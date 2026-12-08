import { DONE_STATUS_CATEGORY } from "../../jira/constants.js";
import { JiraServices } from "../../jira/services.js";
import type { JiraSite } from "../../jira/types.js";
import { jiraIssueUrl, parseJiraIssueKey } from "../../jira/utils.js";
import type {
  BoardAdapter,
  BoardColumn,
  BoardIssue,
  JiraStatuses,
} from "../types.js";

export class JiraBoardAdapter implements BoardAdapter {
  public readonly provider = "jira";

  public constructor(
    private readonly token: string,
    private readonly site: JiraSite,
    private readonly statuses: JiraStatuses,
  ) {}

  public async getIssue(issueKey: string): Promise<BoardIssue> {
    const { key } = parseJiraIssueKey(issueKey);

    const { id, fields } = await JiraServices.loadIssue(
      this.token,
      this.site,
      key,
    );

    return {
      id,
      key: issueKey,
      url: jiraIssueUrl({ site: this.site.site, key }),
      title: fields.summary,
      body: fields.description ?? "",
      open: fields.status.statusCategory.key !== DONE_STATUS_CATEGORY,
      comments: (fields.comment?.comments ?? []).map(({ author, body }) => ({
        author: author?.displayName ?? "Unknown",
        body,
      })),
    };
  }

  public async comment({ key }: BoardIssue, body: string) {
    await JiraServices.comment(
      this.token,
      this.site,
      parseJiraIssueKey(key).key,
      body,
    );
  }

  public async moveCard({ key }: BoardIssue, column: BoardColumn) {
    await JiraServices.transition(
      this.token,
      this.site,
      parseJiraIssueKey(key).key,
      this.statuses[column],
    );

    return true;
  }

  public linkFor({ url }: BoardIssue) {
    return { url, closes: false };
  }
}

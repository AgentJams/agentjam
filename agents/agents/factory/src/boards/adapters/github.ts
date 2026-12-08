import { GitHubServices } from "../../github/services.js";
import { parseIssueKey } from "../../github/utils.js";
import type {
  BoardAdapter,
  BoardColumn,
  BoardIssue,
  GitHubProjectSettings,
} from "../types.js";

export class GitHubBoardAdapter implements BoardAdapter {
  public readonly provider = "github";

  public constructor(
    private readonly token: string,
    private readonly project: GitHubProjectSettings | undefined,
  ) {}

  public async getIssue(key: string): Promise<BoardIssue> {
    const { repository, number } = parseIssueKey(key);

    const { issue, comments } = await GitHubServices.loadIssue(
      this.token,
      repository,
      number,
    );

    return {
      id: issue.node_id,
      key,
      url: issue.html_url,
      title: issue.title,
      body: issue.body ?? "",
      open: issue.state === "open",
      comments: comments.map(({ user, body }) => ({
        author: user?.login ?? "ghost",
        body: body ?? "",
      })),
    };
  }

  public async comment({ url }: BoardIssue, body: string) {
    await GitHubServices.commentOnIssue(this.token, url, body);
  }

  public async moveCard({ id }: BoardIssue, column: BoardColumn) {
    if (this.project === undefined) {
      return false;
    }

    await GitHubServices.moveProjectItem(
      this.token,
      this.project,
      id,
      this.project[column],
    );

    return true;
  }

  public linkFor({ url }: BoardIssue) {
    return { url, closes: true };
  }
}

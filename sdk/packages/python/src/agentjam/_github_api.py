import httpx
from pydantic import BaseModel

from agentjam._errors import AgentJamError
from agentjam._types import JsonSchema

GITHUB_API = "https://api.github.com"
"""The origin of GitHub's REST API."""

REPOSITORY_PROPERTY: JsonSchema = {
    "type": "string",
    "pattern": r"^[\w.-]+/[\w.-]+$",
    "description": "The GitHub repository to watch, as owner/name",
}


class GitHubRepository(BaseModel):
    id: int
    full_name: str
    default_branch: str


async def fetch_github(
    token: str, path: str, etag: str | None = None
) -> httpx.Response:
    """Sends a GET for `path`, or a full URL under the API, with `token`, whatever GitHub answers."""
    headers = {
        "accept": "application/vnd.github+json",
        "authorization": f"Bearer {token}",
        "x-github-api-version": "2022-11-28",
    }
    if etag:
        headers["if-none-match"] = etag

    async with httpx.AsyncClient(base_url=GITHUB_API) as client:
        return await client.get(path, headers=headers)


def construct_github_error(response: httpx.Response, path: str) -> AgentJamError:
    """Describes GitHub's refusal to answer the request for `path`."""
    return AgentJamError(
        f"GitHub answered {response.status_code} for {path}: {response.text}"
    )


async def request_github(
    token: str, path: str, etag: str | None = None
) -> httpx.Response:
    """Sends a GET for `path`, returning GitHub's answer once it's a success or a 304."""
    response = await fetch_github(token, path, etag)
    if response.is_success or response.status_code == 304:
        return response

    raise construct_github_error(response, path)


async def get_repository(token: str, repository: str) -> GitHubRepository:
    """Reads `repository` with `token`, which proves the schedule's human can see it."""
    try:
        response = await request_github(token, f"/repos/{repository}")

        return GitHubRepository.model_validate(response.json())
    except Exception as error:
        raise AgentJamError(
            f"The schedule's GitHub account can't read {repository}, so it can't be watched"
        ) from error

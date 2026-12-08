"""Reads an API's schema, an OpenAPI document or a GraphQL schema, into the endpoints it describes.

Nothing here sends a request. The schema is a file the requester attached, and what it describes is
written onto the task's origin, whatever server the schema itself names, so a schema can add
endpoints to the map and can never add an origin to the test.
"""

import json
import re
import urllib.parse

import common
import policy as rules

try:
    import yaml
except ImportError:
    yaml = None

MANIFEST = "schema/manifest.json"
FORMATS = ("openapi", "graphql")
HTTP_METHODS = ("get", "put", "post", "delete", "options", "head", "patch")
BODY_TYPES = ("application/json", "application/x-www-form-urlencoded", "multipart/form-data")
MAX_ENDPOINTS = 2000
MAX_OPERATIONS = 2000
DEFAULT_GRAPHQL_PATH = "/graphql"
ROOTS = {"query": "Query", "mutation": "Mutation", "subscription": "Subscription"}
GRAPHQL_PARAMS = ["operationName", "query", "variables"]
NAME = r"[_A-Za-z][_0-9A-Za-z]*"


def manifest():
    """What the host wrote about the attached schema, or None when the task has none."""

    found = common.read_json(MANIFEST, {})

    if not found:
        return None

    if found.get("format") not in FORMATS or not isinstance(found.get("file"), str):
        raise common.Problem(f"{MANIFEST} doesn't name a schema this version of sec reads")

    return found


def schema_text(found):
    path = (common.project() / "schema" / found["file"]).resolve()

    if common.project().resolve() not in path.parents or not path.is_file():
        raise common.Problem(f"schema/{found['file']} isn't a file in the project")

    return path.read_text(encoding="utf-8", errors="replace")


def parsed(text):
    """A schema's text as data, read as JSON, or as YAML when it isn't JSON."""

    try:
        return json.loads(text)
    except ValueError:
        pass

    if yaml is None:
        raise common.Problem("The schema isn't JSON, and no YAML reader is installed to read it as YAML")

    try:
        return yaml.safe_load(text)
    except yaml.YAMLError as error:
        raise common.Problem(f"The schema is neither JSON nor YAML: {str(error)[:300]}") from error


def resolved(document, node):
    """A node of the document, followed through one reference into the document itself."""

    reference = node.get("$ref") if isinstance(node, dict) else None

    if not isinstance(reference, str) or not reference.startswith("#/"):
        return node if isinstance(node, dict) else {}

    target = document

    for part in reference[2:].split("/"):
        target = target.get(part.replace("~1", "/").replace("~0", "~")) if isinstance(target, dict) else None

    return target if isinstance(target, dict) else {}


def server_paths(document):
    """The path each server of the document puts before its paths. A server's host is never used."""

    urls = [server.get("url") for server in listed(document.get("servers")) if isinstance(server, dict) and isinstance(server.get("url"), str)]

    if isinstance(document.get("basePath"), str):
        urls.append(document["basePath"])

    paths = [urllib.parse.urlsplit(url).path.rstrip("/") for url in urls]

    return list(dict.fromkeys(paths)) or [""]


def listed(value):
    return value if isinstance(value, list) else []


def body_fields(document, operation):
    """The names of the fields a request body is described with, in the formats a form or a client sends."""

    content = resolved(document, resolved(document, operation.get("requestBody")).get("content"))
    names = []

    for media in BODY_TYPES:
        properties = resolved(document, resolved(document, content.get(media)).get("schema")).get("properties")
        names += [name for name in properties if isinstance(name, str)] if isinstance(properties, dict) else []

    return names


def parameter_names(document, item, operation):
    found = [resolved(document, parameter) for parameter in [*listed(item.get("parameters")), *listed(operation.get("parameters"))]]

    return [parameter["name"] for parameter in found if isinstance(parameter.get("name"), str) and parameter.get("in") not in ("header", "cookie")]


def openapi_endpoints(policy, document):
    """One endpoint for each method of each path an OpenAPI or Swagger document describes, on the task's origin."""

    if not isinstance(document, dict) or not isinstance(document.get("paths"), dict):
        raise common.Problem("The schema has no paths, so it isn't an OpenAPI document")

    endpoints = []

    for prefix in server_paths(document):
        for path, item in document["paths"].items():
            item = resolved(document, item)

            if not isinstance(path, str) or not path.startswith("/"):
                continue

            for method in HTTP_METHODS:
                operation = item.get(method)
                url = f"{policy['origin']}{prefix}{path}"

                if isinstance(operation, dict) and rules.url_in_scope(policy, url):
                    names = [*parameter_names(document, item, operation), *body_fields(document, operation)]
                    label = operation.get("operationId") or operation.get("summary") or ""
                    endpoints.append({"method": method.upper(), "url": url, "params": sorted(set(names)), "source": "schema", "operation": str(label)[:200]})

    return endpoints


def without_text(sdl):
    """A GraphQL schema with its descriptions, strings and comments taken out, so only its definitions are left."""

    return re.sub(r'"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|#[^\n]*', " ", sdl)


def block(text, start):
    """The text between the brace or parenthesis at `start` and the one that closes it."""

    opening = text[start]
    closing = {"{": "}", "(": ")"}[opening]
    depth = 0

    for index in range(start, len(text)):
        depth += (text[index] == opening) - (text[index] == closing)

        if depth == 0:
            return text[start + 1:index], index + 1

    return text[start + 1:], len(text)


def top_level_names(arguments):
    """The names of the arguments in an argument list, leaving out the keys of any default value."""

    names, depth = [], 0

    for token in re.finditer(rf"[{{\[(]|[}}\])]|({NAME})\s*:", arguments):
        if token.group(1) and depth == 0:
            names.append(token.group(1))
        elif not token.group(1):
            depth += 1 if token.group(0) in "{[(" else -1

    return names


def sdl_fields(body):
    fields, position = [], 0

    while True:
        found = re.compile(rf"\s*({NAME})\s*").match(body, position)

        if not found:
            return fields

        position, arguments = found.end(), ""

        if body[position:position + 1] == "(":
            arguments, position = block(body, position)

        fields.append({"name": found.group(1), "arguments": top_level_names(arguments)})
        rest = re.compile(r"\s*:[^\n]*").match(body, position)
        position = rest.end() if rest else position


def sdl_operations(sdl):
    """The fields of a GraphQL schema's root types, read from its schema definition language."""

    text = without_text(sdl)
    roots = dict(ROOTS)
    declared = re.search(r"\bschema\b[^{]*\{", text)

    if declared:
        body, _ = block(text, declared.end() - 1)
        roots.update({kind: name for kind, name in re.findall(rf"({'|'.join(ROOTS)})\s*:\s*({NAME})", body)})

    operations = []

    for kind, name in roots.items():
        for header in re.finditer(rf"\b(?:extend\s+)?type\s+{re.escape(name)}\b[^{{]*\{{", text):
            body, _ = block(text, header.end() - 1)
            operations += [{"kind": kind, **field} for field in sdl_fields(body)]

    return operations


def introspection_operations(document):
    """The fields of a GraphQL schema's root types, read from the answer to an introspection query."""

    schema = (document.get("data") or document).get("__schema") if isinstance(document, dict) else None

    if not isinstance(schema, dict) or not isinstance(schema.get("types"), list):
        raise common.Problem("The schema has no __schema.types, so it isn't a GraphQL introspection result")

    types = {found.get("name"): found for found in schema["types"] if isinstance(found, dict)}
    operations = []

    for kind in ROOTS:
        root = schema.get(f"{kind}Type")
        fields = (types.get(root.get("name")) or {}).get("fields") if isinstance(root, dict) else None

        for field in listed(fields):
            if isinstance(field, dict) and isinstance(field.get("name"), str):
                arguments = [argument.get("name") for argument in listed(field.get("args")) if isinstance(argument, dict) and isinstance(argument.get("name"), str)]
                operations.append({"kind": kind, "name": field["name"], "arguments": arguments})

    return operations


def graphql_endpoints(policy, found, text):
    """The one endpoint a GraphQL API is served from, with the operations its schema declares."""

    try:
        operations = introspection_operations(json.loads(text))
    except ValueError:
        operations = sdl_operations(text)

    if not operations:
        raise common.Problem("The schema declares no query, mutation or subscription, so it isn't a GraphQL schema")

    path = urllib.parse.urlsplit(str(found.get("endpoint") or "")).path
    url = f"{policy['origin']}{path if path not in ('', '/') else DEFAULT_GRAPHQL_PATH}"

    if not rules.url_in_scope(policy, url):
        raise common.Problem(f"{url} isn't a URL of the origin under test")

    return [{"method": "POST", "url": url, "params": GRAPHQL_PARAMS, "source": "schema", "operations": operations[:MAX_OPERATIONS]}]


def read(policy):
    """The endpoints the task's attached schema describes, or None when the task has no schema."""

    found = manifest()

    if found is None:
        return None

    text = schema_text(found)
    endpoints = openapi_endpoints(policy, parsed(text)) if found["format"] == "openapi" else graphql_endpoints(policy, found, text)

    if not endpoints:
        raise common.Problem("The schema describes no endpoint, so there is nothing to add to the map")

    return {"format": found["format"], "file": f"schema/{found['file']}", "endpoints": endpoints[:MAX_ENDPOINTS], "described": len(endpoints)}


def summary(schema):
    operations = sum(len(endpoint.get("operations", [])) for endpoint in schema["endpoints"])
    lines = [f"{schema['file']} is {'an OpenAPI document' if schema['format'] == 'openapi' else 'a GraphQL schema'} describing {schema['described']} endpoints."]

    if operations:
        lines.append(f"Its endpoint serves {operations} operations.")

    if schema["described"] > len(schema["endpoints"]):
        lines.append(f"Only the first {len(schema['endpoints'])} are kept.")

    return "\n".join(lines)

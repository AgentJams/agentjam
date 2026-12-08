"""Reads API schemas into endpoints, and runs `sec schema` and `sec map` on them against a website on 127.0.0.1."""

import json
import unittest

import support
import test_cli

import apischema
import common

OPENAPI = {
    "openapi": "3.0.3",
    "info": {"title": "Shop", "version": "1"},
    "servers": [{"url": "https://api.other.test/v1"}, {"url": "/v1/"}],
    "paths": {
        "/orders": {
            "parameters": [{"name": "X-Trace", "in": "header"}],
            "get": {"operationId": "listOrders", "parameters": [{"name": "page", "in": "query"}, {"$ref": "#/components/parameters/Limit"}]},
            "post": {
                "summary": "Place an order",
                "requestBody": {"content": {"application/json": {"schema": {"$ref": "#/components/schemas/Order"}}}},
            },
        },
        "/orders/{id}": {
            "parameters": [{"name": "id", "in": "path"}],
            "get": {"operationId": "getOrder"},
            "delete": {"operationId": "deleteOrder"},
            "x-internal": {"note": "not a method"},
        },
        "relative": {"get": {}},
        "/bad path": {"get": {}},
    },
    "components": {
        "parameters": {"Limit": {"name": "limit", "in": "query"}},
        "schemas": {"Order": {"type": "object", "properties": {"sku": {"type": "string"}, "quantity": {"type": "integer"}}}},
    },
}

SWAGGER = {
    "swagger": "2.0",
    "host": "api.other.test",
    "basePath": "/api",
    "paths": {"/users": {"post": {"parameters": [{"name": "email", "in": "formData"}, {"name": "body", "in": "body"}]}}},
}

OPENAPI_YAML = """openapi: 3.1.0
info: {title: Shop, version: "1"}
paths:
  /health:
    get:
      operationId: health
  /search:
    get:
      parameters:
        - {name: q, in: query}
"""

SDL = '''
"""The shop's API. type Query { fake: Int } is only a description."""
schema { query: Root mutation: Mutation }

# type Root { commented: Int }
type Root {
  "One order, by its id"
  order(id: ID!, filter: OrderFilter = {status: "open", tags: ["a"]}): Order
  orders(
    first: Int = 10
    after: String
  ): [Order!]!
  me: User
}

extend type Root { version: String }

type Mutation { placeOrder(input: OrderInput!): Order }

type Order { id: ID! total(currency: String): Float }
type Query { notTheRoot: Int }
'''

INTROSPECTION = {
    "data": {
        "__schema": {
            "queryType": {"name": "Query"},
            "mutationType": {"name": "Mutation"},
            "subscriptionType": None,
            "types": [
                {"name": "Query", "fields": [{"name": "order", "args": [{"name": "id"}]}, {"name": "me", "args": []}]},
                {"name": "Mutation", "fields": [{"name": "placeOrder", "args": [{"name": "input"}]}]},
                {"name": "Order", "fields": [{"name": "id", "args": []}]},
            ],
        }
    }
}

POLICY = support.policy()
ORIGIN = POLICY["origin"]


def listed(endpoints):
    return [(endpoint["method"], endpoint["url"]) for endpoint in endpoints]


class AnOpenApiDocument(unittest.TestCase):
    def test_lists_each_method_of_each_path_on_the_tasks_origin(self):
        endpoints = apischema.openapi_endpoints(POLICY, OPENAPI)

        self.assertEqual(listed(endpoints), [
            ("GET", f"{ORIGIN}/v1/orders"), ("POST", f"{ORIGIN}/v1/orders"), ("GET", f"{ORIGIN}/v1/orders/{{id}}"), ("DELETE", f"{ORIGIN}/v1/orders/{{id}}"),
        ])
        self.assertTrue(all(endpoint["source"] == "schema" for endpoint in endpoints))

    def test_never_takes_an_origin_from_the_servers_it_names(self):
        document = {**OPENAPI, "servers": [{"url": "https://api.other.test/v2"}, {"url": "//cdn.other.test/v3"}, {"url": "http://127.0.0.1:8080"}]}
        urls = [url for _, url in listed(apischema.openapi_endpoints(POLICY, document))]

        self.assertTrue(urls)
        self.assertTrue(all(url.startswith(f"{ORIGIN}/") for url in urls))
        self.assertNotIn("other.test", json.dumps(urls))
        self.assertNotIn("127.0.0.1", json.dumps(urls))

    def test_reads_parameters_and_body_fields_through_references_and_leaves_headers_out(self):
        by_key = {(endpoint["method"], endpoint["url"]): endpoint for endpoint in apischema.openapi_endpoints(POLICY, OPENAPI)}

        self.assertEqual(by_key[("GET", f"{ORIGIN}/v1/orders")]["params"], ["limit", "page"])
        self.assertEqual(by_key[("POST", f"{ORIGIN}/v1/orders")]["params"], ["quantity", "sku"])
        self.assertEqual(by_key[("GET", f"{ORIGIN}/v1/orders/{{id}}")]["params"], ["id"])
        self.assertEqual(by_key[("GET", f"{ORIGIN}/v1/orders")]["operation"], "listOrders")
        self.assertEqual(by_key[("POST", f"{ORIGIN}/v1/orders")]["operation"], "Place an order")

    def test_reads_a_swagger_2_document_with_its_base_path(self):
        [endpoint] = apischema.openapi_endpoints(POLICY, SWAGGER)

        self.assertEqual((endpoint["method"], endpoint["url"], endpoint["params"]), ("POST", f"{ORIGIN}/api/users", ["body", "email"]))

    @unittest.skipIf(apischema.yaml is None, "PyYAML isn't installed on this machine")
    def test_reads_yaml(self):
        endpoints = apischema.openapi_endpoints(POLICY, apischema.parsed(OPENAPI_YAML))

        self.assertEqual(listed(endpoints), [("GET", f"{ORIGIN}/health"), ("GET", f"{ORIGIN}/search")])

    @unittest.skipIf(apischema.yaml is None, "PyYAML isn't installed on this machine")
    def test_reads_yaml_without_building_the_objects_it_names(self):
        with self.assertRaises(common.Problem):
            apischema.parsed("paths: !!python/object/apply:os.system ['true']")

    def test_survives_a_document_whose_parts_are_the_wrong_shape(self):
        document = {"paths": {"/a": {"get": {"parameters": "all", "requestBody": {"content": []}}}, "/b": None, "/c": {"get": "yes"}, 7: {"get": {}}}, "servers": "prod"}

        self.assertEqual(listed(apischema.openapi_endpoints(POLICY, document)), [("GET", f"{ORIGIN}/a")])

        for broken in ({}, [], {"paths": []}, None, "text"):
            with self.subTest(broken=broken), self.assertRaises(common.Problem):
                apischema.openapi_endpoints(POLICY, broken)


class AGraphQlSchema(unittest.TestCase):
    def test_reads_the_root_types_fields_from_the_schema_language(self):
        operations = apischema.sdl_operations(SDL)

        self.assertEqual(operations, [
            {"kind": "query", "name": "order", "arguments": ["id", "filter"]},
            {"kind": "query", "name": "orders", "arguments": ["first", "after"]},
            {"kind": "query", "name": "me", "arguments": []},
            {"kind": "query", "name": "version", "arguments": []},
            {"kind": "mutation", "name": "placeOrder", "arguments": ["input"]},
        ])

    def test_reads_the_root_types_fields_from_an_introspection_result(self):
        for document in (INTROSPECTION, INTROSPECTION["data"]):
            with self.subTest(wrapped="data" in document):
                self.assertEqual(apischema.introspection_operations(document), [
                    {"kind": "query", "name": "order", "arguments": ["id"]},
                    {"kind": "query", "name": "me", "arguments": []},
                    {"kind": "mutation", "name": "placeOrder", "arguments": ["input"]},
                ])

    def test_is_one_endpoint_on_the_tasks_origin_at_the_path_the_requester_gave(self):
        for endpoint, expected in (("https://api.other.test/api/graphql?x=1", f"{ORIGIN}/api/graphql"), (f"{ORIGIN}/", f"{ORIGIN}/graphql"), ("", f"{ORIGIN}/graphql")):
            with self.subTest(endpoint=endpoint):
                [found] = apischema.graphql_endpoints(POLICY, {"endpoint": endpoint}, SDL)

                self.assertEqual((found["method"], found["url"], found["source"]), ("POST", expected, "schema"))
                self.assertEqual(len(found["operations"]), 5)

    def test_refuses_text_that_declares_no_operation(self):
        for text in ("type Order { id: ID! }", "", json.dumps({"hello": "world"})):
            with self.subTest(text=text), self.assertRaises(common.Problem):
                apischema.graphql_endpoints(POLICY, {"endpoint": ""}, text)


class WithASchema(test_cli.WithAShop):
    def attach(self, name, schema_format, text, endpoint=""):
        self.cli.write(f"schema/{name}", text)
        self.cli.write("schema/manifest.json", json.dumps({"file": name, "format": schema_format, "endpoint": endpoint}))


class TheSchemaCommand(WithASchema):
    def test_lists_the_endpoints_without_sending_anything(self):
        self.attach("openapi.json", "openapi", json.dumps(OPENAPI))
        code, output = self.cli.run("schema")

        self.assertEqual(code, 0)
        self.assertIn("schema/openapi.json is an OpenAPI document describing 4 endpoints.", output)
        self.assertIn(f"DELETE  {self.shop.origin}/v1/orders/{{id}}", output)
        self.assertEqual(self.cli.run("schema", "--summary"), (0, "schema/openapi.json is an OpenAPI document describing 4 endpoints.\n"))
        self.assertEqual(self.shop.requests, [])

    def test_says_what_is_wrong_with_a_schema_it_cant_read(self):
        for name, schema_format, text, problem in (
            ("openapi.json", "openapi", json.dumps({"info": {}}), "has no paths"),
            ("openapi.json", "openapi", json.dumps({"paths": {}}), "describes no endpoint"),
            ("schema.graphql", "graphql", "type Order { id: ID! }", "declares no query, mutation or subscription"),
        ):
            with self.subTest(problem=problem):
                self.attach(name, schema_format, text)
                code, output = self.cli.run("schema")

                self.assertEqual(code, 2)
                self.assertIn(problem, output)

        self.assertEqual(self.shop.requests, [])

    def test_reads_only_a_schema_file_inside_the_project(self):
        self.cli.write("schema/manifest.json", json.dumps({"file": "../../policy.json", "format": "openapi"}))
        code, output = self.cli.run("schema")

        self.assertEqual(code, 2)
        self.assertIn("isn't a file in the project", output)

    def test_says_when_no_schema_was_attached(self):
        code, output = self.cli.run("schema")

        self.assertEqual(code, 2)
        self.assertIn("No API schema was attached", output)


class MappingWithASchema(WithASchema):
    def test_adds_the_schemas_endpoints_to_the_ones_the_crawl_reached(self):
        self.attach("openapi.json", "openapi", json.dumps({"paths": {"/products": {"get": {"operationId": "listProducts", "parameters": [{"name": "category", "in": "query"}]}}, "/api/orders": {"post": {}}}}))
        code, output = self.cli.run("map")
        found = self.cli.read("map.json")
        by_key = {(endpoint["method"], endpoint["url"]): endpoint for endpoint in found["endpoints"]}

        self.assertEqual(code, 0)
        self.assertIn("2 of the endpoints are described by schema/openapi.json, and none of them was requested.", output)
        self.assertEqual(found["schema"], {"file": "schema/openapi.json", "format": "openapi", "endpoints": 2})
        self.assertEqual(by_key[("POST", f"{self.shop.origin}/api/orders")]["source"], "schema")
        self.assertEqual(by_key[("GET", f"{self.shop.origin}/products")]["operation"], "listProducts")
        self.assertEqual(by_key[("GET", f"{self.shop.origin}/products")]["params"], ["category", "id", "sort"])
        self.assertEqual(by_key[("GET", f"{self.shop.origin}/about")]["source"], "link")

    def test_requests_nothing_the_schema_describes(self):
        self.attach("openapi.json", "openapi", json.dumps({"paths": {"/api/orders": {"post": {}, "delete": {}}, "/api/only-in-schema": {"get": {}}}}))
        self.cli.run("map")

        self.assertEqual(self.paths("POST"), [])
        self.assertEqual(self.paths("DELETE"), [])
        self.assertNotIn("/api/only-in-schema", self.paths())

    def test_maps_a_graphql_schema_as_one_endpoint_with_its_operations(self):
        self.attach("schema.graphql", "graphql", SDL, f"{self.shop.origin}/api/graphql")
        self.cli.run("map")
        [endpoint] = [endpoint for endpoint in self.cli.read("map.json")["endpoints"] if endpoint["source"] == "schema"]

        self.assertEqual((endpoint["method"], endpoint["url"]), ("POST", f"{self.shop.origin}/api/graphql"))
        self.assertEqual([operation["name"] for operation in endpoint["operations"]], ["order", "orders", "me", "version", "placeOrder"])
        self.assertEqual(self.paths("POST"), [])

    def test_maps_as_before_without_a_schema(self):
        code, _ = self.cli.run("map")

        self.assertEqual(code, 0)
        self.assertNotIn("schema", self.cli.read("map.json"))

    def test_maps_nothing_when_the_schema_cant_be_read(self):
        self.attach("openapi.json", "openapi", "{")
        code, _ = self.cli.run("map")

        self.assertEqual(code, 2)
        self.assertEqual(self.shop.requests, [])


if __name__ == "__main__":
    unittest.main()
